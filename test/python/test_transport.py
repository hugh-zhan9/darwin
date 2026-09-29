import asyncio
import json
import io
import struct
import zlib
from PIL import Image
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

from god_feishu.worker import Transport, normalize_event, approval_card, image_data_url
from god_feishu.vendor.feishu import _build_markdown_post_rows, FeishuAdapterParts
from god_feishu.vendor.messages import MessageParts
from lark_oapi.api.im.v1 import P2ImMessageReceiveV1


def picture(format='PNG'):
    output = io.BytesIO()
    Image.new('RGB', (2, 2), (255, 0, 0)).save(output, format=format)
    return output.getvalue()


def inbound(kind, content, mentions=None):
    return P2ImMessageReceiveV1({'event': {
        'sender': {'sender_type': 'user', 'sender_id': {'open_id': 'owner'}},
        'message': {'message_id': 'm', 'chat_id': 'g', 'chat_type': 'group',
                    'message_type': kind, 'content': json.dumps(content), 'mentions': mentions or []},
    }})


class RenderingTest(unittest.TestCase):
    def test_fenced_code_does_not_swallow_trailing_prose(self):
        rows = _build_markdown_post_rows('before\n```python\nprint(1)\n```\nafter')
        self.assertEqual([r[0]['text'] for r in rows], ['before', '```python\nprint(1)\n```', 'after'])

    def test_chunks_unicode_empty_exact_and_code(self):
        split = MessageParts.truncate_message
        self.assertEqual(split('', 3000), [''])
        self.assertEqual(split('😀' * 3000, 3000), ['😀' * 3000])
        parts = split('😀' * 6001, 3000)
        self.assertTrue(all(len(p) <= 3000 for p in parts))
        self.assertEqual(sum(p.count('😀') for p in parts), 6001)
        parts = split('```python\n' + 'print(1)\n' * 1000 + '```\nend', 3000)
        self.assertTrue(all(p.count('```') % 2 == 0 for p in parts))
        self.assertIn('end', parts[-1])

    def test_bot_mention_ids_preserved_and_command_normalized(self):
        data = inbound('text', {'text': '@_user_1 /new god'}, [
            {'key': '@_user_1', 'name': 'Bot', 'id': {'open_id': 'bot'}}])
        result = normalize_event(data, 'bot')
        self.assertEqual(json.loads(result['message']['content'])['text'], '/new god')
        self.assertEqual(result['message']['mentions'][0]['id']['open_id'], 'bot')
        self.assertEqual(result['sender']['sender_id']['open_id'], 'owner')

    def test_rich_post_keeps_text_and_images_and_rejects_other_media(self):
        post = {'zh_cn': {'title': '', 'content': [[{'tag': 'text', 'text': 'hello'}]]}}
        result = normalize_event(inbound('post', post), 'bot')
        self.assertEqual(json.loads(result['message']['content'])['text'], 'hello')
        post['zh_cn']['content'] = [[{'tag': 'img', 'image_key': 'image'}]]
        self.assertEqual(json.loads(normalize_event(inbound('post', post), 'bot')['message']['content'])['image_keys'], ['image'])
        post['zh_cn']['content'].append([{'tag': 'media', 'file_key': 'file_video'}])
        self.assertEqual(normalize_event(inbound('post', post), 'bot')['message']['message_type'], 'unsupported')

    def test_image_only_preserves_resource_and_routing_without_downloading(self):
        data = inbound('image', {'image_key': 'img_fixture'})
        data.event.message.thread_id = 'omt_topic'
        message = normalize_event(data, 'bot')['message']
        self.assertEqual(message['thread_id'], 'omt_topic')
        self.assertEqual(json.loads(message['content']), {'text': '', 'image_keys': ['img_fixture']})
        self.assertEqual(normalize_event(inbound('image', {}), 'bot')['message']['message_type'], 'unsupported')

    def test_image_formats_and_size_limit(self):
        for format, mime in [('PNG', 'png'), ('JPEG', 'jpeg'), ('WEBP', 'webp'), ('GIF', 'gif')]:
            self.assertTrue(image_data_url(picture(format)).startswith(f'data:image/{mime};base64,'))
        damaged = bytearray(picture()); damaged[29] ^= 1  # Break IHDR CRC.
        for data in [b'', b'<svg/>', b'not an image', b'GIF89a' + b'x' * (5 * 1024 * 1024), bytes(damaged), picture()[:45]]:
            with self.assertRaises((ValueError, OSError, SyntaxError)):
                image_data_url(data)
        # Valid PNG header with oversized dimensions: reject before pixel allocation.
        big = bytearray(picture()); big[16:24] = struct.pack('!II', 5000, 5000)
        big[29:33] = struct.pack('!I', zlib.crc32(big[12:29]) & 0xffffffff)
        with self.assertRaisesRegex(ValueError, 'dimensions'):
            image_data_url(bytes(big))
        output = io.BytesIO()
        Image.new('RGB', (2, 2), 'red').save(output, format='GIF', save_all=True, append_images=[Image.new('RGB', (2, 2), 'blue')])
        with self.assertRaisesRegex(ValueError, 'animation'):
            image_data_url(output.getvalue())

    def test_single_use_card_no_session_or_always(self):
        card = approval_card('opaque', 'request details')
        actions = card['elements'][1]['actions']
        self.assertEqual([a['value'] for a in actions], [
            {'god_action': 'approve', 'token': 'opaque'}, {'god_action': 'deny', 'token': 'opaque'}])

    def test_topic_identity_survives_sdk_normalization(self):
        data = inbound('text', {'text': 'continue without mention'})
        data.event.message.thread_id = 'omt_topic'
        data.event.message.root_id = 'om_root'
        data.event.message.parent_id = 'om_parent'
        result = normalize_event(data, 'bot')['message']
        self.assertEqual((result['thread_id'], result['root_id'], result['parent_id']), ('omt_topic', 'om_root', 'om_parent'))


class SendTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        with patch.dict('os.environ', {'FEISHU_APP_SECRET': 'fixture'}):
            self.transport = Transport({'appId': 'fixture', 'botOpenId': 'bot'})
        self.calls = []
        def create(request):
            self.calls.append(request)
            return NS(success=lambda: True, data=NS(message_id='m1'))
        self.transport._client = NS(im=NS(v1=NS(message=NS(create=create, update=create))))

    async def test_sdk_request_builder_and_chunk_payload(self):
        result = await self.transport.execute({'method': 'send', 'params': {'chatId': 'oc_chat', 'text': '# Title\n' + '中文 ' * 1500}})
        self.assertEqual(result, {'messageId': 'm1'})
        self.assertGreater(len(self.calls), 1)
        for request in self.calls:
            self.assertEqual(request.receive_id_type, 'chat_id')
            self.assertEqual(request.request_body.receive_id, 'oc_chat')
            self.assertEqual(request.request_body.msg_type, 'post')
            self.assertTrue(request.request_body.uuid)

    async def test_image_download_uses_original_message_resource_and_is_all_or_nothing(self):
        def get(request):
            self.calls.append(request)
            return NS(success=lambda: True, file=io.BytesIO(picture()))
        self.transport._client.im.v1.message_resource = NS(get=get)
        params = {'messageId': 'om_original', 'imageKeys': ['img_a', 'img_b']}
        result = await self.transport.execute({'method': 'downloadImages', 'params': params})
        self.assertEqual(len(result['images']), 2)
        self.assertEqual([r.message_id for r in self.calls], ['om_original', 'om_original'])
        self.assertEqual([r.file_key for r in self.calls], ['img_a', 'img_b'])
        self.assertTrue(all(r.type == 'image' for r in self.calls))
        self.calls.clear()
        def fail_second(request):
            self.calls.append(request)
            return NS(success=lambda: request.file_key == 'img_a', file=io.BytesIO(picture()))
        self.transport._client.im.v1.message_resource.get = fail_second
        with self.assertRaises(RuntimeError):
            await self.transport.execute({'method': 'downloadImages', 'params': params})
        self.assertEqual(len(self.calls), 2)
        for keys in [[], ['img_a'] * 2, ['img_' + str(i) for i in range(6)], ['https://example.test/p.png'], ['../../secret']]:
            with self.assertRaises(ValueError):
                await self.transport.execute({'method': 'downloadImages', 'params': {**params, 'imageKeys': keys}})
        self.assertEqual(len(self.calls), 2)

    async def test_acknowledgement_uses_original_message_and_get_once(self):
        def react(request):
            self.calls.append(request)
            return NS(success=lambda: True)
        self.transport._client.im.v1.message_reaction = NS(create=react)
        result = await self.transport.execute({'method': 'acknowledge', 'params': {'messageId': 'om_original'}})
        self.assertEqual(result, {})
        self.assertEqual(self.calls[0].message_id, 'om_original')
        self.assertEqual(self.calls[0].request_body.reaction_type.emoji_type, 'Get')
        for message_id in ['', 'omt_topic', '../../messages', None]:
            with self.assertRaises(ValueError):
                await self.transport.execute({'method': 'acknowledge', 'params': {'messageId': message_id}})
        self.assertEqual(len(self.calls), 1)
        def fail(request):
            self.calls.append(request)
            return NS(success=lambda: False, code=999)
        self.transport._client.im.v1.message_reaction.create = fail
        with self.assertRaises(RuntimeError):
            await self.transport.execute({'method': 'acknowledge', 'params': {'messageId': 'om_original'}})
        self.assertEqual(len(self.calls), 2)

    async def test_error_is_not_retried(self):
        def fail(request):
            self.calls.append(request)
            return NS(success=lambda: False, code=999)
        self.transport._client.im.v1.message.create = fail
        with self.assertRaises(RuntimeError):
            await self.transport.execute({'method': 'send', 'params': {'chatId': 'oc_chat', 'text': 'hello'}})
        self.assertEqual(len(self.calls), 1)

    async def test_approval_and_update_use_actual_sdk_contracts(self):
        await self.transport.execute({'method': 'approval', 'params': {'chatId': 'oc_chat', 'token': 't', 'text': 'details'}})
        self.assertEqual(self.calls[-1].request_body.msg_type, 'interactive')
        await self.transport.execute({'method': 'edit', 'params': {'messageId': 'm1', 'text': 'done'}})
        self.assertEqual(self.calls[-1].message_id, 'm1')

    def topic_replies(self):
        def reply(request):
            self.calls.append(request)
            return NS(success=lambda: True, data=NS(message_id='om_reply', thread_id='omt_topic', root_id='om_root', chat_id='oc_chat'))
        self.transport._client.im.v1.message.reply = reply

    async def test_open_topic_uses_real_reply_contract_and_checks_identity(self):
        self.topic_replies()
        params = {'chatId': 'oc_chat', 'rootMessageId': 'om_root', 'text': 'new session'}
        result = await self.transport.execute({'method': 'openTopic', 'params': params})
        self.assertEqual(result, {'chatId': 'oc_chat', 'rootMessageId': 'om_root', 'topicId': 'omt_topic'})
        request = self.calls[-1]
        self.assertEqual(request.message_id, 'om_root')
        self.assertTrue(request.request_body.reply_in_thread)
        self.assertTrue(request.request_body.uuid)
        self.transport._client.im.v1.message.reply = lambda _: NS(success=lambda: True, data=NS(message_id='orphan'))
        with self.assertRaisesRegex(RuntimeError, 'identity'):
            await self.transport.execute({'method': 'openTopic', 'params': params})

    async def test_topic_chunks_and_approval_all_reply_to_same_root(self):
        self.topic_replies()
        target = {'chatId': 'oc_chat', 'rootMessageId': 'om_root', 'topicId': 'omt_topic'}
        await self.transport.execute({'method': 'send', 'params': {**target, 'text': '中文 ' * 2500}})
        self.assertGreater(len(self.calls), 1)
        await self.transport.execute({'method': 'approval', 'params': {**target, 'token': 't', 'text': 'details'}})
        self.assertEqual(self.calls[-1].request_body.msg_type, 'interactive')
        for request in self.calls:
            self.assertEqual(request.message_id, 'om_root')
            self.assertTrue(request.request_body.reply_in_thread)

    async def test_failed_topic_reply_never_falls_back_to_main_chat(self):
        def fail(request):
            self.calls.append(request)
            return NS(success=lambda: False, code=230019)
        self.transport._client.im.v1.message.reply = fail
        target = {'chatId': 'oc_chat', 'rootMessageId': 'om_root', 'topicId': 'omt_topic', 'text': 'private task result'}
        with self.assertRaises(RuntimeError):
            await self.transport.execute({'method': 'send', 'params': target})
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0].message_id, 'om_root')
        del target['rootMessageId']
        with self.assertRaises(ValueError):
            await self.transport.execute({'method': 'send', 'params': target})
        self.assertEqual(len(self.calls), 1)


if __name__ == '__main__':
    unittest.main()
