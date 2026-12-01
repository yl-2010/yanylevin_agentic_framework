// simpath <udid> [gapSeconds]
// Handwriting on a booted simulator: one finger stroke per stdin line, with a pen-up gap between strokes
// (default 0.12 s). A line is `seconds x0 y0 x1 y1 ...`: a polyline in landscape-right (simrotate 4) ratios,
// 0...1 of the rotated screen, traced at 120 Hz over `seconds`. Fast strokes take ~0.05 s, slow ones ~1 s.
// Build: clang -fobjc-arc -I. -framework Foundation -framework AppKit -F/Library/Developer/PrivateFrameworks -framework CoreSimulator simpath.m -o /tmp/simpath
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <objc/message.h>
#import <SimulatorApp/Indigo.h>

typedef IndigoMessage *(*MouseFn)(CGPoint *, CGPoint *, uint32_t, unsigned long, CGSize, uint32_t);

static IndigoMessage *touch(MouseFn fn, CGPoint p, int direction, size_t *size) {
  IndigoMessage *source = fn(&p, NULL, 0x32, direction, CGSizeMake(1, 1), 0);
  source->payload.event.touch.xRatio = p.x;
  source->payload.event.touch.yRatio = p.y;
  size_t stride = sizeof(IndigoPayload);
  *size = sizeof(IndigoMessage) + stride;
  uint8_t *dst = calloc(1, *size);
  IndigoMessage *m = (IndigoMessage *)dst;
  m->innerSize = (uint32_t)stride;
  m->eventType = IndigoEventTypeTouch;
  m->payload.eventKind = 0xB;
  m->payload.timestamp = mach_absolute_time();
  memcpy(dst + 0x30, ((uint8_t *)source) + 0x30, sizeof(IndigoTouch));
  free(source);
  memcpy(dst + 0x20 + stride, dst + 0x20, stride);
  IndigoPayload *second = (IndigoPayload *)(dst + 0x20 + stride);
  second->event.touch.field1 = 1;
  second->event.touch.field2 = 2;
  return m;
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc < 2) { fprintf(stderr, "usage: simpath <udid> [gapSeconds] < strokes\n"); return 2; }
    NSString *udid = [NSString stringWithUTF8String:argv[1]];
    double gap = argc > 2 ? atof(argv[2]) : 0.12;
    NSString *dev = @"/Applications/Xcode-beta.app/Contents/Developer";
    void *kit = dlopen("/Applications/Xcode-beta.app/Contents/SharedFrameworks/SimulatorKit.framework/SimulatorKit", RTLD_NOW);
    MouseFn fn = (MouseFn)dlsym(kit, "IndigoHIDMessageForMouseNSEvent");
    Class clientClass = NSClassFromString(@"SimulatorKit.SimDeviceLegacyHIDClient");
    if (!fn || !clientClass) { fprintf(stderr, "SimulatorKit missing\n"); return 1; }
    NSError *err = nil;
    id service = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(NSClassFromString(@"SimServiceContext"), NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"), dev, &err);
    id set = ((id (*)(id, SEL, NSError **))objc_msgSend)(service, NSSelectorFromString(@"defaultDeviceSetWithError:"), &err);
    id device = nil;
    for (id d in [set valueForKey:@"devices"]) {
      if ([[[d valueForKey:@"UDID"] UUIDString] isEqualToString:udid]) { device = d; break; }
    }
    if (!device) { fprintf(stderr, "device not found\n"); return 1; }
    id client = ((id (*)(id, SEL, id, NSError **))objc_msgSend)([clientClass alloc], NSSelectorFromString(@"initWithDevice:error:"), device, &err);
    if (!client) { fprintf(stderr, "no HID client: %s\n", err.description.UTF8String); return 1; }
    dispatch_queue_t q = dispatch_queue_create("simdrag", DISPATCH_QUEUE_SERIAL);
    SEL send = NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:");
    void (^post)(CGPoint, int) = ^(CGPoint p, int direction) {
      size_t size = 0;
      IndigoMessage *m = touch(fn, p, direction, &size);
      dispatch_semaphore_t done = dispatch_semaphore_create(0);
      ((void (*)(id, SEL, IndigoMessage *, BOOL, dispatch_queue_t, void (^)(NSError *)))objc_msgSend)(client, send, m, YES, q, ^(NSError *e) {
        if (e) fprintf(stderr, "send: %s\n", e.description.UTF8String);
        dispatch_semaphore_signal(done);
      });
      dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC));
    };
    NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
    NSString *text = [[NSString alloc] initWithData:input encoding:NSUTF8StringEncoding];
    int strokes = 0;
    for (NSString *line in [text componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet]) {
      NSMutableArray<NSNumber *> *nums = [NSMutableArray array];
      for (NSString *w in [line componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceCharacterSet]) {
        if (w.length) [nums addObject:@(w.doubleValue)];
      }
      if (nums.count < 5) continue;
      double seconds = nums[0].doubleValue;
      NSMutableArray<NSValue *> *pts = [NSMutableArray array];
      for (NSUInteger k = 1; k + 1 < nums.count; k += 2) {
        double lx = nums[k].doubleValue, ly = nums[k + 1].doubleValue;
        [pts addObject:[NSValue valueWithPoint:NSMakePoint(ly, 1 - lx)]];
      }
      double total = 0;
      for (NSUInteger k = 1; k < pts.count; k++) {
        NSPoint p = pts[k - 1].pointValue, q = pts[k].pointValue;
        total += hypot(q.x - p.x, q.y - p.y);
      }
      if (strokes > 0) usleep((useconds_t)(gap * 1e6));
      int steps = MAX(2, (int)(seconds * 120));
      double frame = seconds / steps;
      NSPoint first = pts[0].pointValue;
      post(CGPointMake(first.x, first.y), 1);
      for (int i = 1; i <= steps; i++) {
        double want = total * i / steps, run = 0;
        NSPoint at = pts.lastObject.pointValue;
        for (NSUInteger k = 1; k < pts.count; k++) {
          NSPoint p = pts[k - 1].pointValue, q = pts[k].pointValue;
          double len = hypot(q.x - p.x, q.y - p.y);
          if (run + len >= want && len > 0) {
            double t = (want - run) / len;
            at = NSMakePoint(p.x + (q.x - p.x) * t, p.y + (q.y - p.y) * t);
            break;
          }
          run += len;
        }
        usleep((useconds_t)(frame * 1e6));
        post(CGPointMake(at.x, at.y), 1);
      }
      NSPoint last = pts.lastObject.pointValue;
      post(CGPointMake(last.x, last.y), 2);
      strokes++;
    }
    printf("drew %d strokes\n", strokes);
  }
  return 0;
}
