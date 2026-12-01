// simrotate <udid> <orientation>  (1 portrait, 2 upside down, 3 landscape left, 4 landscape right)
// Sends the GSEvent that Simulator.app sends from Device > Rotate, to the guest's PurpleWorkspacePort.
// Wire format from facebook/idb FBSimulatorControl/HID/SimulatorPurpleHID.swift.
#import <Foundation/Foundation.h>
#import <mach/mach.h>
#import <objc/message.h>

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc < 3) { fprintf(stderr, "usage: simrotate <udid> <1-4>\n"); return 2; }
    NSString *udid = [NSString stringWithUTF8String:argv[1]];
    uint32_t orientation = (uint32_t)atoi(argv[2]);
    NSString *dev = @"/Applications/Xcode-beta.app/Contents/Developer";
    Class ctx = NSClassFromString(@"SimServiceContext");
    if (!ctx) { fprintf(stderr, "no CoreSimulator\n"); return 1; }
    NSError *err = nil;
    id service = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(ctx, NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"), dev, &err);
    id set = ((id (*)(id, SEL, NSError **))objc_msgSend)(service, NSSelectorFromString(@"defaultDeviceSetWithError:"), &err);
    id device = nil;
    for (id d in [set valueForKey:@"devices"]) {
      if ([[[d valueForKey:@"UDID"] UUIDString] isEqualToString:udid]) { device = d; break; }
    }
    if (!device) { fprintf(stderr, "device not found\n"); return 1; }
    mach_port_t port = ((mach_port_t (*)(id, SEL, id, NSError **))objc_msgSend)(device, NSSelectorFromString(@"lookup:error:"), @"PurpleWorkspacePort", &err);
    if (!port) { fprintf(stderr, "no PurpleWorkspacePort: %s\n", err.description.UTF8String); return 1; }
    uint8_t buf[112] = {0};
    uint32_t *w = (uint32_t *)buf;
    w[0x00 / 4] = 0x13;   // MACH_MSGH_BITS(COPY_SEND, 0)
    w[0x04 / 4] = 108;    // msgh_size
    w[0x08 / 4] = port;   // remote port
    w[0x14 / 4] = 0x7B;   // msgh_id
    w[0x18 / 4] = 50 | 0x20000; // GSEventTypeDeviceOrientationChanged | host flag
    w[0x48 / 4] = 4;      // record_info_size
    w[0x4C / 4] = orientation;
    kern_return_t kr = mach_msg((mach_msg_header_t *)buf, MACH_SEND_MSG | MACH_SEND_TIMEOUT, 108, 0, MACH_PORT_NULL, 2000, MACH_PORT_NULL);
    if (kr != KERN_SUCCESS) { fprintf(stderr, "mach_msg: %s\n", mach_error_string(kr)); return 1; }
    printf("sent orientation %u to %s\n", orientation, udid.UTF8String);
  }
  return 0;
}
