// simdrag <udid> <x0> <y0> <x1> <y1> [seconds] [holdSeconds]
// One finger drag on a booted simulator, from (x0, y0) to (x1, y1) over `seconds` (default 0.5), with an
// optional still hold at the end before the finger lifts. Ratios are 0...1 of the native (portrait) screen,
// like simtap: a landscape-right (simrotate 4) point (lx, ly) is (ly, 1 - lx).
// Moves are touch-down messages at new points, the same way Simulator.app streams a mouse drag.
// Build: clang -fobjc-arc -I. -framework Foundation -F/Library/Developer/PrivateFrameworks -framework CoreSimulator simdrag.m -o /tmp/simdrag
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
    if (argc < 6) { fprintf(stderr, "usage: simdrag <udid> <x0> <y0> <x1> <y1> [seconds] [holdSeconds]\n"); return 2; }
    NSString *udid = [NSString stringWithUTF8String:argv[1]];
    CGPoint a = CGPointMake(atof(argv[2]), atof(argv[3]));
    CGPoint b = CGPointMake(atof(argv[4]), atof(argv[5]));
    double seconds = argc > 6 ? atof(argv[6]) : 0.5;
    double hold = argc > 7 ? atof(argv[7]) : 0;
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
    int steps = MAX(2, (int)(seconds * 120));
    double frame = seconds / steps;
    post(a, 1);
    for (int i = 1; i <= steps; i++) {
      double t = (double)i / steps;
      usleep((useconds_t)(frame * 1e6));
      post(CGPointMake(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t), 1);
    }
    if (hold > 0) usleep((useconds_t)(hold * 1e6));
    post(b, 2);
    printf("dragged %.3f,%.3f -> %.3f,%.3f in %.2fs\n", a.x, a.y, b.x, b.y, seconds);
  }
  return 0;
}
