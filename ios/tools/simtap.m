// simtap <udid> <xRatio> <yRatio> [holdSeconds]
// One finger tap, or a press held for holdSeconds (a long press), on a booted simulator. Ratios are 0...1 of the native (portrait) screen,
// so a landscape-right (simrotate 4) point (lx, ly) is (ly, 1 - lx).
// Wire format and envelope from facebook/idb FBSimulatorControl/HID/SimulatorIndigoHID.swift.
// Build: clang -fobjc-arc -I. -framework Foundation -F/Library/Developer/PrivateFrameworks -framework CoreSimulator simtap.m -o /tmp/simtap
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
    if (argc < 4) { fprintf(stderr, "usage: simtap <udid> <xRatio> <yRatio> [holdSeconds]\n"); return 2; }
    NSString *udid = [NSString stringWithUTF8String:argv[1]];
    CGPoint p = CGPointMake(atof(argv[2]), atof(argv[3]));
    double hold = argc > 4 ? atof(argv[4]) : 0;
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
    dispatch_queue_t q = dispatch_queue_create("simtap", DISPATCH_QUEUE_SERIAL);
    SEL send = NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:");
    for (int direction = 1; direction <= 2; direction++) {
      size_t size = 0;
      IndigoMessage *m = touch(fn, p, direction, &size);
      dispatch_semaphore_t done = dispatch_semaphore_create(0);
      ((void (*)(id, SEL, IndigoMessage *, BOOL, dispatch_queue_t, void (^)(NSError *)))objc_msgSend)(client, send, m, YES, q, ^(NSError *e) {
        if (e) fprintf(stderr, "send: %s\n", e.description.UTF8String);
        dispatch_semaphore_signal(done);
      });
      dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC));
      usleep(direction == 1 && hold > 0 ? (useconds_t)(hold * 1e6) : 80000);
    }
    printf("tapped %.3f,%.3f\n", p.x, p.y);
  }
  return 0;
}
