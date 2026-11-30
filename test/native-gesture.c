/* Replay contact frames without moving the system cursor or injecting input. */
#include "../native/raw.c"
#include <assert.h>
#include <stdio.h>

static char events[32];
static unsigned used;
static double last_x, last_y;
static void record(char kind, double x, double y) {
    assert(used + 1 < sizeof(events));
    events[used++] = kind;
    events[used] = 0;
    last_x = x;
    last_y = y;
}

static void gestures(void) {
    Contact f[] = {{2, 0, 0, true, true}, {9, 50, 0, true, true}, {3, 60, 0, true, true}};
    Gesture g = {0};
    gesture_report(&g, 2, 10, f, 1, false, record);
    assert(!used); /* hybrid frame still incomplete */
    gesture_report(&g, 0, 10, f + 1, 1, false, record);
    f[0].y = f[1].y = 12;
    gesture_report(&g, 2, 11, f, 2, false, record);
    assert(last_y == 12 && last_x == 0);
    f[0].x += 8; f[1].x += 8;
    gesture_report(&g, 2, 12, f + 1, 1, false, record); /* same IDs, reversed slot order */
    gesture_report(&g, 0, 12, f, 1, false, record);
    assert(!strcmp(events, "bpp") && last_x == 8 && last_y == 0);
    f[0].tip = false;
    gesture_report(&g, 2, 13, f, 2, false, record);
    f[0].tip = true;
    gesture_report(&g, 2, 14, f, 2, false, record);
    f[1].x += 25;
    gesture_report(&g, 2, 15, f, 2, false, record);
    assert(!strcmp(events, "bppebz") && fabs(last_x - log(1.5)) < 1e-9);
    f[1].id++;
    gesture_report(&g, 2, 16, f, 2, false, record);
    assert(!strcmp(events, "bppebzeb")); /* re-baseline, no jump */
    gesture_report(&g, 3, 17, f, 3, false, record);
    assert(!g.mode && events[used - 1] == 'c');
    unsigned before = used;
    f[1].confident = false;
    gesture_report(&g, 2, 18, f, 2, false, record);
    f[1].confident = true;
    gesture_report(&g, 2, 19, f, 2, true, record);
    assert(used == before); /* palm and mechanical button */
    gesture_report(&g, 2, 20, f, 1, false, record);
    gesture_report(&g, 0, 21, f + 1, 1, false, record);
    assert(!g.remaining && used == before); /* never merge different scans */
}

static void fine_motion(void) {
    Gesture g = {0};
    Contact f[] = {{1, 0, 0, true, true}, {2, 50, 0, true, true}};
    used = 0;
    gesture_report(&g, 2, 0, f, 2, false, record);
    f[0].y = 1;  /* only one finger moved */
    gesture_report(&g, 2, 1, f, 2, false, record);
    assert(!strcmp(events, "b"));
    f[0].y = f[1].y = 0.25;
    gesture_report(&g, 2, 2, f, 2, false, record);
    assert(!strcmp(events, "b"));
    f[0].y = f[1].y = 0.5;
    gesture_report(&g, 2, 3, f + 1, 1, false, record);
    gesture_report(&g, 0, 3, f, 1, false, record);
    assert(!strcmp(events, "bp") && last_y == 0.5); /* includes travel before recognition */
    f[0].x += 0.125; f[1].x += 0.125;
    gesture_report(&g, 2, 4, f, 2, false, record);
    assert(!strcmp(events, "bpp") && last_x == 0.125 && last_y == 0);
    gesture_cancel(&g, record);
    used = 0;
    gesture_report(&g, 2, 5, f, 2, false, record);
    f[0].x -= 0.5; f[1].x += 0.5;
    gesture_report(&g, 2, 6, f, 2, false, record);
    assert(!strcmp(events, "b"));
    f[0].x -= 1; f[1].x += 1;
    gesture_report(&g, 2, 7, f, 2, false, record);
    assert(!strcmp(events, "bz") && last_x > 0);
}

static void hid_fixture(void) {
    // One-finger hybrid descriptor, non-consecutive indices, inches x 10^-2.
    HIDP_VALUE_CAPS v[5] = {0};
    unsigned usage[] = {COUNT, SCAN, ID, X, Y};
    unsigned index[] = {12, 11, 4, 2, 8};
    for (int i = 0; i < 5; ++i) {
        v[i].ReportID = 7;
        v[i].UsagePage = i < 3 ? DIGITIZER : 1;
        v[i].LinkCollection = i < 2 ? 0 : 5;
        v[i].NotRange.Usage = usage[i];
        v[i].NotRange.DataIndex = index[i];
        v[i].LogicalMax = 960;
        v[i].PhysicalMax = 100;
        v[i].UnitsExp = 14;
        v[i].Units = 0x13;
    }
    HIDP_BUTTON_CAPS b[2] = {0};
    for (int i = 0; i < 2; ++i) {
        b[i].ReportID = 7;
        b[i].UsagePage = DIGITIZER;
        b[i].LinkCollection = 5;
        b[i].NotRange.Usage = i ? CONFIDENCE : TIP;
        b[i].NotRange.DataIndex = i ? 9 : 6;
    }
    pad.capacity = 13;
    assert(map_fields(v, 5, b, 2));
    assert(pad.slots == 1 && pad.report_id == 7);
    pad.values = calloc(pad.capacity, sizeof(*pad.values));
    pad.items = calloc(pad.capacity, sizeof(*pad.items));
    USHORT fields[] = {6, 9, 4, 2, 8, 12, 11};
    for (unsigned i = 0; i < ARRAYSIZE(fields); ++i) pad.items[i].DataIndex = fields[i];
    used = 0;
    for (unsigned scan = 0; scan < 3; ++scan) {
        for (unsigned finger = 0; finger < 2; ++finger) {
            ULONG data[] = {1, 1, finger, finger * 100 + (scan == 2 ? 80 : 0),
                            scan ? 120 : 0, finger ? 0 : 2, scan};
            for (unsigned i = 0; i < ARRAYSIZE(data); ++i) pad.items[i].RawValue = data[i];
            decode_data(ARRAYSIZE(data), record);
        }
        if (scan == 1) assert(fabs(last_y - 12) < 1e-9);
    }
    assert(!strcmp(events, "bpp") && fabs(last_x - 8) < 1e-9 && last_y == 0);
    forget();
}

// When available, exercise the Windows HID parser with the machine's own
// preparsed descriptor. Reports are built in memory, never sent to hardware.
static void local_devices(void) {
    UINT count = 0;
    assert(GetRawInputDeviceList(NULL, &count, sizeof(RAWINPUTDEVICELIST)) == 0);
    RAWINPUTDEVICELIST *list = calloc(count + 1, sizeof(*list));
    UINT n = GetRawInputDeviceList(list, &count, sizeof(*list));
    assert(n != (UINT)-1);
    unsigned tested = 0;
    for (UINT i = 0; i < n; ++i) {
        if (list[i].dwType != RIM_TYPEHID) continue;
        RID_DEVICE_INFO info = {.cbSize = sizeof(info)};
        UINT size = sizeof(info);
        if (GetRawInputDeviceInfoW(list[i].hDevice, RIDI_DEVICEINFO, &info, &size) == (UINT)-1 ||
            info.hid.usUsagePage != DIGITIZER || info.hid.usUsage != TOUCHPAD) continue;
        assert(load_device(list[i].hDevice));
        BYTE *wire = calloc(1, pad.report_size);
        assert(wire);
        used = 0;
        for (unsigned scan = 0; scan < 3; ++scan) {
            unsigned done = 0;
            while (done < 2) {
                assert(HidP_InitializeReportForID(HidP_Input, pad.report_id, pad.descriptor, (char *)wire, pad.report_size) == HIDP_STATUS_SUCCESS);
                HIDP_DATA items[12] = {{0}};
                ULONG length = 0;
                items[length++] = (HIDP_DATA){.DataIndex = pad.count, .RawValue = done ? 0 : 2};
                if (pad.scan >= 0) items[length++] = (HIDP_DATA){.DataIndex = pad.scan, .RawValue = scan};
                for (unsigned s = 0; done < 2 && s < pad.slots; ++s, ++done) {
                    const Slot *slot = &pad.slot[s];
                    items[length++] = (HIDP_DATA){.DataIndex = slot->id, .RawValue = done};
                    items[length++] = (HIDP_DATA){.DataIndex = slot->x, .RawValue = 200 + 300 * done + (scan == 2 ? 200 : 0)};
                    items[length++] = (HIDP_DATA){.DataIndex = slot->y, .RawValue = scan ? 300 : 100};
                    items[length++] = (HIDP_DATA){.DataIndex = slot->tip, .On = TRUE};
                    items[length++] = (HIDP_DATA){.DataIndex = slot->confident, .On = TRUE};
                }
                assert(HidP_SetData(HidP_Input, items, &length, pad.descriptor, (char *)wire, pad.report_size) == HIDP_STATUS_SUCCESS);
                report(wire, pad.report_size, record);
            }
        }
        assert(!strcmp(events, "bpp") && last_x > 0 && last_y == 0);
        printf("Local descriptor replay passed (report %u, %u slots, %u bytes)\n", pad.report_id, pad.slots, pad.report_size);
        ++tested;
        free(wire);
        forget();
    }
    free(list);
    printf("Local precision touchpad descriptors exercised: %u\n", tested);
}

int main(void) {
    gestures();
    fine_motion();
    hid_fixture();
    local_devices();
    puts("Gesture and HID replay passed");
    return 0;
}
