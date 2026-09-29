"""Single-account Hermes transport adaptation. stdin/stdout are private NDJSON.

Session routing, permissions, deduplication and Codex approvals belong to Node.
No Hermes installation, gateway singleton or model loop is imported here.
"""
import asyncio
import base64
import re
import json
import io
import logging
import os
import sys
from uuid import uuid4

_protocol = sys.stdout
# Official SDK may print diagnostics; never let them corrupt the IPC stream.

import lark_oapi as lark
from PIL import Image
from lark_oapi.core.const import FEISHU_DOMAIN
from lark_oapi.api.im.v1 import GetMessageResourceRequest, CreateMessageReactionRequest, CreateMessageReactionRequestBody, Emoji
from lark_oapi.event.callback.model.p2_card_action_trigger import P2CardActionTriggerResponse
from god_feishu.vendor.feishu import (
    FeishuAdapterParts, _FeishuBotIdentity, normalize_feishu_message,
    _strip_edge_self_mentions, _MARKDOWN_HINT_RE, _run_official_feishu_ws_client,
)
from god_feishu.vendor.messages import MessageParts

# SDK logs can include credentials/URLs. Emit only our fixed diagnostic codes.
logging.disable(logging.CRITICAL)


def emit(value):
    _protocol.write(json.dumps(value, ensure_ascii=False) + '\n')
    _protocol.flush()


def normalize_event(data, bot_id):
    """Keep transport IDs, use the upstream parser for text and rich posts."""
    event = data.event
    raw = json.loads(lark.JSON.marshal(event))
    message = raw.get('message') or {}
    if message.get('message_type') in ('text', 'post', 'image'):
        parsed = normalize_feishu_message(
            message_type=message['message_type'], raw_content=message.get('content', ''),
            mentions=getattr(event.message, 'mentions', None),
            bot=_FeishuBotIdentity(open_id=bot_id),
        )
        # Images stay as references until Node has authorized and deduplicated the message.
        if parsed.media_refs or (message['message_type'] == 'image' and not parsed.image_keys):
            message['message_type'] = 'unsupported'
        else:
            text = _strip_edge_self_mentions(parsed.text_content, parsed.mentions)
            message['message_type'] = 'text'
            message['content'] = json.dumps({'text': text, 'image_keys': parsed.image_keys}, ensure_ascii=False)
    return raw


def image_data_url(data):
    if not data or len(data) > 5 * 1024 * 1024:
        raise ValueError('image size limit')
    formats = {'PNG': 'image/png', 'JPEG': 'image/jpeg', 'WEBP': 'image/webp', 'GIF': 'image/gif'}
    with Image.open(io.BytesIO(data), formats=list(formats)) as image:
        if image.width * image.height > 20_000_000 or getattr(image, 'is_animated', False):
            raise ValueError('image dimensions or animation not supported')
        mime = formats[image.format]
        image.verify()
    with Image.open(io.BytesIO(data), formats=list(formats)) as image:
        image.load()  # Reject truncated data before Codex could silently omit the image.
    return f'data:{mime};base64,' + base64.b64encode(data).decode('ascii')


def approval_card(token, description):
    # Adapted from Hermes FeishuAdapter.send_exec_approval. Remove Session/Always
    # and replace Hermes approval_queue identifiers with an opaque Codex token.
    def button(label, action, kind):
        return {'tag': 'button', 'text': {'tag': 'plain_text', 'content': label},
                'type': kind, 'value': {'god_action': action, 'token': token}}
    return {
        'config': {'wide_screen_mode': True},
        'header': {'title': {'content': 'Codex 请求单次批准', 'tag': 'plain_text'}, 'template': 'orange'},
        'elements': [
            {'tag': 'markdown', 'content': description},
            {'tag': 'action', 'actions': [button('批准本次', 'approve', 'primary'), button('拒绝', 'deny', 'danger')]},
        ],
    }


class Transport(FeishuAdapterParts, MessageParts):
    def __init__(self, config):
        self._app_id = config['appId']
        self._app_secret = os.environ['FEISHU_APP_SECRET']
        self.bot_id = config['botOpenId']
        self._client = self._build_lark_client(FEISHU_DOMAIN)
        # Bound HTTP calls so parent shutdown cannot leave a pending send forever.
        self._client._config.timeout = 15
        self._loop = asyncio.get_running_loop()
        self._ws_thread_loop = None
        self._ws_reconnect_nonce = 30
        self._ws_reconnect_interval = 120
        self._ws_ping_interval = None
        self._ws_ping_timeout = None
        self.stopping = False
        self._image_download_lock = asyncio.Lock()

    async def _run_blocking(self, fn, *args):
        return await asyncio.to_thread(fn, *args)

    def receive(self, data):
        try:
            event = normalize_event(data, self.bot_id)
            self._loop.call_soon_threadsafe(emit, {'event': 'message', 'data': event})
        except Exception:
            self._loop.call_soon_threadsafe(emit, {'event': 'diagnostic', 'code': 'invalid_message'})

    def card(self, data):
        # A toast acknowledges the click, not permission approval. Parent verifies
        # operator, chat, message id, binding and live request before responding.
        event = json.loads(lark.JSON.marshal(data.event))
        self._loop.call_soon_threadsafe(emit, {'event': 'card', 'data': event})
        return P2CardActionTriggerResponse({'toast': {'type': 'info', 'content': '已收到，请以机器人回复为准。'}})

    async def websocket(self):
        handler = (lark.EventDispatcherHandler.builder('', '')
                   .register_p2_im_message_receive_v1(self.receive)
                   .register_p2_card_action_trigger(self.card).build())
        client = lark.ws.Client(
            app_id=self._app_id, app_secret=self._app_secret, event_handler=handler,
            domain=FEISHU_DOMAIN, log_level=lark.LogLevel.ERROR,
            # Retain Hermes's Channel signaling; needed for group @mention events.
            extra_ua_tags=['channel'],
        )
        emit({'event': 'ready'})  # Worker ready; not a claim of Feishu connectivity.
        await asyncio.to_thread(_run_official_feishu_ws_client, client, self)
        if not self.stopping:
            emit({'event': 'fatal', 'code': 'websocket_stopped'})

    async def raw_send(self, params, kind, payload):
        topic = params.get('topicId')
        root = params.get('rootMessageId')
        if bool(topic) != bool(root):
            raise ValueError('incomplete topic destination')
        response = await self._send_raw_message(
            chat_id=params['chatId'], msg_type=kind, payload=payload, reply_to=root,
            metadata={'thread_id': topic, 'reply_to_message_id': root} if topic else None)
        if not self._response_succeeded(response):
            raise RuntimeError(f'Feishu API code {getattr(response, "code", "unknown")}')
        if topic and getattr(response.data, 'thread_id', None) != topic:
            raise RuntimeError('unexpected topic destination')
        return response.data.message_id

    async def execute(self, request):
        method = request['method']
        p = request['params']
        if method == 'acknowledge':
            if not isinstance(p.get('messageId'), str) or not re.fullmatch(r'om_[A-Za-z0-9_-]{1,256}', p['messageId']):
                raise ValueError('invalid reaction message')
            body = CreateMessageReactionRequestBody.builder().reaction_type(Emoji.builder().emoji_type('Get').build()).build()
            request = CreateMessageReactionRequest.builder().message_id(p['messageId']).request_body(body).build()
            result = await self._run_blocking(self._client.im.v1.message_reaction.create, request)
            if not self._response_succeeded(result):
                raise RuntimeError('reaction unavailable')
            return {}
        if method == 'downloadImages':
            keys = p.get('imageKeys')
            if (not isinstance(p.get('messageId'), str) or not re.fullmatch(r'om_[A-Za-z0-9_-]{1,256}', p['messageId'])
                    or not isinstance(keys, list) or not 1 <= len(keys) <= 5
                    or any(not isinstance(key, str) or not re.fullmatch(r'img_[A-Za-z0-9_-]{1,256}', key) for key in keys)
                    or len(set(keys)) != len(keys)):
                raise ValueError('invalid image references')
            async with self._image_download_lock:
                images = []
                for key in keys:
                    request = GetMessageResourceRequest.builder().message_id(p['messageId']).file_key(key).type('image').build()
                    result = await self._run_blocking(self._client.im.v1.message_resource.get, request)
                    if not self._response_succeeded(result) or result.file is None:
                        raise RuntimeError('image resource unavailable')
                    try:
                        data = result.file.read(5 * 1024 * 1024 + 1)
                    finally:
                        result.file.close()
                    images.append(await self._run_blocking(image_data_url, data))
                return {'images': images}
        if method == 'openTopic':
            kind, payload = self._build_outbound_payload(p['text'])
            body = self._build_reply_message_body(content=payload, msg_type=kind, reply_in_thread=True, uuid_value=str(uuid4()))
            result = await self._run_blocking(self._client.im.v1.message.reply, self._build_reply_message_request(p['rootMessageId'], body))
            if not self._response_succeeded(result):
                raise RuntimeError(f'Feishu API code {getattr(result, "code", "unknown")}')
            topic = getattr(result.data, 'thread_id', None)
            if not topic or getattr(result.data, 'root_id', None) != p['rootMessageId'] or getattr(result.data, 'chat_id', None) != p['chatId']:
                raise RuntimeError('missing or unexpected topic identity')
            return {'chatId': p['chatId'], 'topicId': topic, 'rootMessageId': p['rootMessageId']}
        if method == 'send':
            prefer_post = bool(_MARKDOWN_HINT_RE.search(p['text']))
            ids = []
            for chunk in self.truncate_message(p['text'] or '(空消息)', 3000):
                kind, payload = self._build_outbound_payload(chunk, prefer_post=prefer_post)
                ids.append(await self.raw_send(p, kind, payload))
            return {'messageId': ids[-1]}
        if method == 'edit':
            kind, payload = self._build_outbound_payload(p['text'])
            body = self._build_update_message_body(msg_type=kind, content=payload)
            result = await self._run_blocking(self._client.im.v1.message.update, self._build_update_message_request(p['messageId'], body))
            if not self._response_succeeded(result):
                raise RuntimeError(f'Feishu API code {getattr(result, "code", "unknown")}')
            return {}
        if method == 'approval':
            card = approval_card(p['token'], p['text'])
            return {'messageId': await self.raw_send(p, 'interactive', json.dumps(card, ensure_ascii=False))}
        raise ValueError('unsupported transport operation')

    async def request(self, value):
        try:
            result = await self.execute(value)
            emit({'id': value['id'], 'result': result})
        except Exception:
            # Do not leak HTTP response bodies, prompts, tokens or SDK errors.
            error = {
                'downloadImages': '图片读取失败：请检查资源权限、图片是否为有效静态图片、单张不超过 5 MiB / 2000 万像素；未提交给 Codex。',
                'acknowledge': '飞书表情回执失败；未自动重试。',
            }.get(value.get('method'), '飞书发送失败；未自动重试。')
            emit({'id': value.get('id'), 'error': error})


async def main():
    reader = asyncio.StreamReader(limit=2 * 1024 * 1024)
    protocol = asyncio.StreamReaderProtocol(reader)
    await asyncio.get_running_loop().connect_read_pipe(lambda: protocol, sys.stdin)
    config = json.loads(await reader.readline())
    transport = Transport(config)
    ws = asyncio.create_task(transport.websocket())
    tasks = set()
    try:
        while line := await reader.readline():
            task = asyncio.create_task(transport.request(json.loads(line)))
            tasks.add(task)
            task.add_done_callback(tasks.discard)
    finally:
        transport.stopping = True
        if transport._ws_thread_loop:
            transport._ws_thread_loop.call_soon_threadsafe(transport._ws_thread_loop.stop)
        await asyncio.gather(*tasks, return_exceptions=True)
        await ws


if __name__ == '__main__':
    sys.stdout = sys.stderr
    try:
        asyncio.run(main())
    except Exception:
        emit({'event': 'fatal', 'code': 'transport_failed'})
        raise SystemExit(1)
