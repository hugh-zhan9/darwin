#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <UserNotifications/UserNotifications.h>
#import <mach-o/dyld.h>

static BOOL LocalURL(NSURL *url) {
  return url && [url.scheme.lowercaseString isEqualToString:@"http"] && [url.host isEqualToString:@"127.0.0.1"] && url.port.integerValue > 0 && url.port.integerValue <= 65535 && !url.user.length && !url.password.length;
}
static BOOL SameOrigin(NSURL *url, NSURL *origin) {
  return LocalURL(url) && LocalURL(origin) && [url.port isEqual:origin.port];
}
static BOOL DeliveryID(NSString *value) {
  return [value isKindOfClass:NSString.class] && value.length == 36 && [value rangeOfString:@"^[a-fA-F0-9-]{36}$" options:NSRegularExpressionSearch].location != NSNotFound;
}
static NSString *CLIPath(void) {
  char buffer[PATH_MAX]; uint32_t size = sizeof(buffer);
  if (_NSGetExecutablePath(buffer, &size) != 0) return nil;
  return [[[[NSString stringWithUTF8String:buffer] stringByResolvingSymlinksInPath] stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"darwin"];
}
static NSString *RunCLI(NSArray<NSString *> *arguments, NSString * __autoreleasing *errorOut) {
  NSTask *task = [NSTask new]; task.executableURL = [NSURL fileURLWithPath:CLIPath()]; task.arguments = arguments;
  NSPipe *out = [NSPipe pipe], *err = [NSPipe pipe]; task.standardOutput = out; task.standardError = err;
  NSError *error = nil;
  if (![task launchAndReturnError:&error]) {
    if (errorOut) *errorOut = error.localizedDescription ?: @"无法启动 Darwin 命令";
    return nil;
  }
  __block NSData *data, *errData;
  dispatch_group_t reads = dispatch_group_create();
  dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  dispatch_group_async(reads, queue, ^{ data = [out.fileHandleForReading readDataToEndOfFile]; });
  dispatch_group_async(reads, queue, ^{ errData = [err.fileHandleForReading readDataToEndOfFile]; });
  [task waitUntilExit];
  dispatch_group_wait(reads, DISPATCH_TIME_FOREVER);
  NSString *errText = [[[NSString alloc] initWithData:errData encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (errText.length > 300) errText = [errText substringToIndex:300];
  if (task.terminationStatus != 0) {
    if (errorOut) *errorOut = errText.length ? errText : [NSString stringWithFormat:@"命令退出码 %d", task.terminationStatus];
    return nil;
  }
  if (data.length > 32768) {
    if (errorOut) *errorOut = @"本机返回数据过长";
    return nil;
  }
  return [[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static NSImage *DarwinStatusBarIcon(void) {
  NSImage *image = [NSImage imageWithSize:NSMakeSize(18.0, 18.0) flipped:YES drawingHandler:^BOOL(NSRect rect) {
    [NSGraphicsContext saveGraphicsState];
    NSAffineTransform *tx = [NSAffineTransform transform];
    [tx translateXBy:rect.origin.x yBy:rect.origin.y];
    [tx scaleXBy:rect.size.width / 18.0 yBy:rect.size.height / 18.0];
    [tx concat];

    NSBezierPath *body = [NSBezierPath bezierPath];
    [body moveToPoint:NSMakePoint(11.3, 2.1)];
    [body curveToPoint:NSMakePoint(14.3, 4.15) controlPoint1:NSMakePoint(13.0, 2.1) controlPoint2:NSMakePoint(14.0, 3.0)];
    [body lineToPoint:NSMakePoint(17.35, 5.5)];
    [body curveToPoint:NSMakePoint(14.35, 7.05) controlPoint1:NSMakePoint(16.35, 6.45) controlPoint2:NSMakePoint(15.2, 6.95)];
    [body curveToPoint:NSMakePoint(13.3, 11.45) controlPoint1:NSMakePoint(13.95, 8.6) controlPoint2:NSMakePoint(14.1, 10.1)];
    [body curveToPoint:NSMakePoint(8.6, 13.55) controlPoint1:NSMakePoint(12.3, 13.05) controlPoint2:NSMakePoint(10.55, 13.65)];
    [body curveToPoint:NSMakePoint(5.2, 12.9) controlPoint1:NSMakePoint(7.25, 13.45) controlPoint2:NSMakePoint(6.1, 13.15)];
    [body lineToPoint:NSMakePoint(1.45, 14.2)];
    [body curveToPoint:NSMakePoint(1.25, 13.55) controlPoint1:NSMakePoint(1.05, 14.3) controlPoint2:NSMakePoint(0.95, 13.9)];
    [body lineToPoint:NSMakePoint(4.8, 10.75)];
    [body curveToPoint:NSMakePoint(8.15, 4.55) controlPoint1:NSMakePoint(6.0, 8.65) controlPoint2:NSMakePoint(6.9, 6.35)];
    [body curveToPoint:NSMakePoint(11.3, 2.1) controlPoint1:NSMakePoint(9.05, 2.95) controlPoint2:NSMakePoint(10.05, 2.1)];
    [body closePath];

    NSBezierPath *legs = [NSBezierPath bezierPath];
    legs.lineWidth = 1.15;
    legs.lineCapStyle = NSLineCapStyleRound;
    legs.lineJoinStyle = NSLineJoinStyleRound;
    [legs moveToPoint:NSMakePoint(7.7, 13.0)];
    [legs lineToPoint:NSMakePoint(8.35, 15.8)];
    [legs moveToPoint:NSMakePoint(6.95, 15.8)];
    [legs lineToPoint:NSMakePoint(9.2, 15.8)];
    [legs moveToPoint:NSMakePoint(10.55, 12.95)];
    [legs lineToPoint:NSMakePoint(11.45, 15.8)];
    [legs moveToPoint:NSMakePoint(10.65, 15.8)];
    [legs lineToPoint:NSMakePoint(12.9, 15.8)];

    [[NSColor blackColor] setFill];
    [[NSColor blackColor] setStroke];
    [body fill];
    [legs stroke];

    NSGraphicsContext.currentContext.compositingOperation = NSCompositingOperationClear;
    [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(11.55, 4.15, 1.5, 1.5)] fill];
    NSBezierPath *wing = [NSBezierPath bezierPath];
    wing.lineWidth = 1.05;
    wing.lineCapStyle = NSLineCapStyleRound;
    [wing moveToPoint:NSMakePoint(10.8, 7.25)];
    [wing curveToPoint:NSMakePoint(4.55, 11.25) controlPoint1:NSMakePoint(10.0, 9.65) controlPoint2:NSMakePoint(7.35, 11.35)];
    [wing stroke];

    [NSGraphicsContext restoreGraphicsState];
    return YES;
  }];
  image.template = YES;
  image.accessibilityDescription = @"Darwin";
  return image;
}

@interface GodDesktop : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply, UNUserNotificationCenterDelegate>
@property(nonatomic,strong) NSWindow *window;
@property(nonatomic,strong) WKWebView *web;
@property(nonatomic,strong) NSStatusItem *statusItem;
@property(nonatomic,strong) NSURL *origin;
@property(nonatomic,copy) NSString *delivery;
@property(nonatomic,copy) NSString *loadingDelivery;
@property(nonatomic,assign) BOOL opening;
@property(nonatomic,assign) BOOL pendingInteractive;
@property(nonatomic,assign) NSTimeInterval lastSilentReconnectAt;
@property(nonatomic,assign) BOOL needsPairing;
@property(nonatomic,assign) NSUInteger requestGeneration;
@property(nonatomic,assign) BOOL notificationAllowed;
@property(nonatomic,assign) BOOL choosingDirectory;
@end
@implementation GodDesktop
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  NSMenu *menu = [NSMenu new]; NSMenuItem *root = [NSMenuItem new]; NSMenu *appMenu = [NSMenu new];
  NSMenuItem *openItem = [appMenu addItemWithTitle:@"打开工作台" action:@selector(openWorkbench:) keyEquivalent:@"0"]; openItem.target = self;
  NSMenuItem *browserItem = [appMenu addItemWithTitle:@"在浏览器打开" action:@selector(openBrowser:) keyEquivalent:@""]; browserItem.target = self;
  [appMenu addItem:NSMenuItem.separatorItem];
  [appMenu addItemWithTitle:@"退出桌面界面" action:@selector(terminate:) keyEquivalent:@"q"];
  root.submenu = appMenu; [menu addItem:root]; NSApp.mainMenu = menu;
  NSMenuItem *editRoot = [[NSMenuItem alloc] initWithTitle:@"编辑" action:nil keyEquivalent:@""]; NSMenu *edit = [[NSMenu alloc] initWithTitle:@"编辑"];
  [edit addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
  [edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
  [edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
  [edit addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
  editRoot.submenu = edit; [menu addItem:editRoot];
  NSMenuItem *windowRoot = [[NSMenuItem alloc] initWithTitle:@"窗口" action:nil keyEquivalent:@""]; NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:@"窗口"];
  NSMenuItem *closeItem = [windowMenu addItemWithTitle:@"关闭窗口（后台继续）" action:@selector(closeWindow:) keyEquivalent:@"w"]; closeItem.target = self; windowRoot.submenu = windowMenu; [menu addItem:windowRoot];
  self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSSquareStatusItemLength];
  self.statusItem.button.image = DarwinStatusBarIcon();
  self.statusItem.button.imagePosition = NSImageOnly;
  self.statusItem.button.toolTip = @"Darwin";
  NSMenu *tray = [NSMenu new]; NSMenuItem *show = [tray addItemWithTitle:@"打开工作台" action:@selector(openWorkbench:) keyEquivalent:@""]; show.target = self;
  NSMenuItem *browser = [tray addItemWithTitle:@"在浏览器打开" action:@selector(openBrowser:) keyEquivalent:@""]; browser.target = self;
  [tray addItem:NSMenuItem.separatorItem]; [tray addItemWithTitle:@"退出桌面界面（后台继续）" action:@selector(terminate:) keyEquivalent:@""]; self.statusItem.menu = tray;
  UNUserNotificationCenter.currentNotificationCenter.delegate = self;
  [self openWorkbench:nil];
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender { (void)sender; return NO; }
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag { (void)sender;(void)flag; [self openWorkbench:nil]; return YES; }
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
  (void)app; for (NSURL *url in urls) {
    if (!([url.scheme.lowercaseString isEqualToString:@"darwin"] || [url.scheme.lowercaseString isEqualToString:@"god"]) || ![url.host isEqualToString:@"workbench"]) continue;
    self.delivery = nil; self.needsPairing = YES; self.requestGeneration++;
    for (NSURLQueryItem *item in [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO].queryItems) if ([item.name isEqualToString:@"delivery"] && DeliveryID(item.value)) self.delivery = item.value;
    [self openWorkbench:nil];
  }
}
- (void)showError:(NSString *)detail {
  NSAlert *alert = [NSAlert new]; alert.messageText = @"Darwin 工作台暂未连接";
  NSString *base = @"已有任务与历史保留。请确认本机服务已更新并启动，然后从菜单重新打开工作台。";
  alert.informativeText = detail.length ? [NSString stringWithFormat:@"%@\n\n详细原因：%@", base, detail] : base;
  [alert addButtonWithTitle:@"知道了"]; [alert runModal];
}
- (void)openWorkbench:(id)sender { (void)sender; [self openWorkbenchInteractive:YES]; }
- (void)openWorkbenchInteractive:(BOOL)interactive {
  if (self.opening) {
    if (interactive) self.pendingInteractive = YES;
    return;
  }
  if (interactive && self.window && self.web && !self.needsPairing && !self.delivery) { [self.window makeKeyAndOrderFront:nil]; [NSApp activateIgnoringOtherApps:YES]; return; }
  if (!interactive) {
    NSTimeInterval now = NSDate.date.timeIntervalSinceReferenceDate;
    if (now - self.lastSilentReconnectAt < 15.0) return;
    self.lastSilentReconnectAt = now;
  }
  self.opening = YES; self.pendingInteractive = NO; NSUInteger generation = self.requestGeneration;
  NSString *delivery = self.delivery;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
    NSString *cliError = nil;
    NSString *started = RunCLI(@[@"start"], &cliError);
    NSMutableArray *args = [NSMutableArray arrayWithArray:@[@"ui",@"--url"]];
    if (DeliveryID(delivery)) [args addObjectsFromArray:@[@"--delivery",delivery]];
    NSString *value = started ? RunCLI(args, &cliError) : nil; NSURL *url = value ? [NSURL URLWithString:value] : nil;
    BOOL valid = LocalURL(url) && [url.path isEqualToString:@"/"] && [url.fragment hasPrefix:@"ticket="];
    if (!valid && !cliError.length) cliError = @"本机工作台返回了无效入口地址";
    dispatch_async(dispatch_get_main_queue(), ^{
      self.opening = NO;
      BOOL retryInteractive = self.pendingInteractive; self.pendingInteractive = NO;
      if (generation != self.requestGeneration || retryInteractive) { [self openWorkbenchInteractive:(interactive || retryInteractive)]; return; }
      if (!valid) {
        self.needsPairing = YES;
        if (interactive) [self showError:cliError];
        return;
      }
      self.origin = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%@/",url.port]];
      if (!self.window) {
        self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,1180,780) styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskMiniaturizable|NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
        self.window.title = @"Darwin · 研发工作台"; self.window.minSize = NSMakeSize(540,480); self.window.releasedWhenClosed = NO; self.window.delegate = self; [self.window center];
      }
      [self.web.configuration.userContentController removeScriptMessageHandlerForName:@"godNotifications"];
      [self.web.configuration.userContentController removeScriptMessageHandlerForName:@"godWorkbench"];
      [self.web.configuration.userContentController removeScriptMessageHandlerForName:@"godDirectories" contentWorld:WKContentWorld.pageWorld];
      WKWebViewConfiguration *config = [WKWebViewConfiguration new]; config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
      [config.userContentController addScriptMessageHandler:self name:@"godNotifications"];
      [config.userContentController addScriptMessageHandler:self name:@"godWorkbench"];
      [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"godDirectories"];
      self.web = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:config]; self.web.autoresizingMask = NSViewWidthSizable|NSViewHeightSizable; self.web.navigationDelegate = self; self.window.contentView = self.web;
      self.needsPairing = NO; self.loadingDelivery = delivery; self.delivery = nil;
      [self.web loadRequest:[NSURLRequest requestWithURL:url]];
      if (interactive) { [self.window makeKeyAndOrderFront:nil]; [NSApp activateIgnoringOtherApps:YES]; }
    });
  });
}
- (void)closeWindow:(id)sender { (void)sender; [self.window performClose:nil]; }
- (void)openBrowser:(id)sender { (void)sender; dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{ RunCLI(@[@"ui"], NULL); }); }
- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
  if (web != self.web) { decision(WKNavigationActionPolicyCancel); return; } NSURL *url = action.request.URL;
  if (SameOrigin(url,self.origin)) { decision(WKNavigationActionPolicyAllow); return; }
  decision(WKNavigationActionPolicyCancel);
  if (([url.scheme.lowercaseString isEqualToString:@"darwin"] || [url.scheme.lowercaseString isEqualToString:@"god"]) && action.navigationType == WKNavigationTypeLinkActivated) { [self application:NSApp openURLs:@[url]]; return; }
  if (action.navigationType == WKNavigationTypeLinkActivated && [@[@"https",@"http"] containsObject:url.scheme.lowercaseString]) [[NSWorkspace sharedWorkspace] openURL:url];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error { (void)navigation; if (web != self.web) return; if (error.code != NSURLErrorCancelled) { self.needsPairing = YES; self.delivery = self.loadingDelivery; [self showError:error.localizedDescription]; } }
- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error { [self webView:web didFailProvisionalNavigation:navigation withError:error]; }
- (void)notificationStatus {
  [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings){
    dispatch_async(dispatch_get_main_queue(), ^{ self.notificationAllowed = settings.authorizationStatus == UNAuthorizationStatusAuthorized;
      NSString *script = self.notificationAllowed ? @"window.dispatchEvent(new CustomEvent('god-notifications',{detail:true}))" : @"window.dispatchEvent(new CustomEvent('god-notifications',{detail:false}))";
      [self.web evaluateJavaScript:script completionHandler:nil];
    });
  }];
}
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
  (void)controller; WKSecurityOrigin *sender = message.frameInfo.securityOrigin;
  if (message.webView != self.web || !message.frameInfo.mainFrame || ![sender.protocol isEqualToString:@"http"] || ![sender.host isEqualToString:@"127.0.0.1"] || sender.port != self.origin.port.integerValue || ![message.body isKindOfClass:NSDictionary.class]) return;
  NSDictionary *body = message.body; NSString *kind = body[@"kind"]; if (![kind isKindOfClass:NSString.class]) return;
  if ([message.name isEqualToString:@"godWorkbench"]) {
    if (![kind isEqualToString:@"reconnect"]) return;
    self.delivery = DeliveryID(body[@"deliveryId"]) ? body[@"deliveryId"] : nil;
    self.needsPairing = YES; self.requestGeneration++;
    [self openWorkbenchInteractive:NO];
    return;
  }
  if (![message.name isEqualToString:@"godNotifications"]) return;
  if ([kind isEqualToString:@"status"]) { [self notificationStatus]; return; }
  if ([kind isEqualToString:@"enable"]) { [UNUserNotificationCenter.currentNotificationCenter requestAuthorizationWithOptions:UNAuthorizationOptionAlert|UNAuthorizationOptionSound completionHandler:^(BOOL granted,NSError *error){(void)granted;(void)error;[self notificationStatus];}]; return; }
  if (![kind isEqualToString:@"notify"] || !self.notificationAllowed || !DeliveryID(body[@"deliveryId"]) || ![body[@"title"] isKindOfClass:NSString.class] || ![body[@"message"] isKindOfClass:NSString.class]) return;
  NSString *title = body[@"title"], *text = body[@"message"];
  UNMutableNotificationContent *content = [UNMutableNotificationContent new]; content.title = [title substringToIndex:MIN(title.length,120)]; content.body = [text substringToIndex:MIN(text.length,500)]; content.userInfo = @{@"deliveryId":body[@"deliveryId"]};
  UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil];
  [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request withCompletionHandler:nil];
}
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message replyHandler:(void (^)(id, NSString *))reply {
  (void)controller; WKSecurityOrigin *sender = message.frameInfo.securityOrigin;
  if (message.webView != self.web || !message.frameInfo.mainFrame || ![sender.protocol isEqualToString:@"http"] || ![sender.host isEqualToString:@"127.0.0.1"] || sender.port != self.origin.port.integerValue || ![message.name isEqualToString:@"godDirectories"] || ![message.body isKindOfClass:NSDictionary.class]) { reply(nil,@"目录选择来源无效"); return; }
  id root = message.body[@"root"];
  if (![root isKindOfClass:NSString.class] || ![root isAbsolutePath] || [root length] > 8192 || self.choosingDirectory) { reply(nil,@"目录选择请求无效或已有选择窗口"); return; }
  self.choosingDirectory = YES; WKWebView *web = self.web;
  NSOpenPanel *panel = [NSOpenPanel openPanel]; panel.canChooseDirectories = YES; panel.canChooseFiles = NO; panel.allowsMultipleSelection = NO; panel.canCreateDirectories = NO;
  panel.title = @"选择项目目录"; panel.prompt = @"选择目录"; panel.directoryURL = [NSURL fileURLWithPath:root isDirectory:YES];
  [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
    self.choosingDirectory = NO;
    if (web != self.web) { reply(nil,@"页面已切换，请重新选择"); return; }
    reply(result == NSModalResponseOK ? panel.URL.path : NSNull.null,nil);
  }];
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:(void (^)(void))completion {
  (void)center; NSString *value = response.notification.request.content.userInfo[@"deliveryId"];
  dispatch_async(dispatch_get_main_queue(), ^{ if (DeliveryID(value)) self.delivery = value; [self openWorkbench:nil]; completion(); });
}
@end
int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 4 && strcmp(argv[1],"--check-url") == 0) return SameOrigin([NSURL URLWithString:@(argv[3])],[NSURL URLWithString:@(argv[2])]) ? 0 : 1;
    NSApplication *app = NSApplication.sharedApplication; [app setActivationPolicy:NSApplicationActivationPolicyRegular];
    static GodDesktop *delegate; delegate = [GodDesktop new]; app.delegate = delegate; [app run];
  }
  return 0;
}
