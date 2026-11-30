#include "raw.h"
#include <hidsdi.h>
#include <math.h>
#include <stddef.h>
#include <stdlib.h>

enum { DIGITIZER = 0x0d, TOUCHPAD = 5, COUNT = 0x54, SCAN = 0x56, ID = 0x51,
       TIP = 0x42, CONFIDENCE = 0x47, X = 0x30, Y = 0x31, NO_INDEX = -1 };

typedef struct {
    int id, x, y, tip, confident;
    double sx, sy;
} Slot;

static struct {
    HANDLE device;
    PHIDP_PREPARSED_DATA descriptor;
    HIDP_DATA *items;
    ULONG *values;
    ULONG capacity;
    unsigned slots, report_size;
    UCHAR report_id;
    int count, scan, buttons[3];
    Slot slot[MAX_CONTACTS];
    Gesture gesture;
    bool ready;
} pad;
static void *buffer;
static UINT buffer_size;

static void forget(void) {
    free(pad.descriptor);
    free(pad.items);
    free(pad.values);
    memset(&pad, 0, sizeof(pad));
}

bool raw_listen(HWND window, bool enable) {
    RAWINPUTDEVICE registration = {DIGITIZER, TOUCHPAD,
        enable ? RIDEV_INPUTSINK | RIDEV_DEVNOTIFY : RIDEV_REMOVE, enable ? window : NULL};
    if (!enable) {
        forget();
        free(buffer);
        buffer = NULL;
        buffer_size = 0;
    }
    return RegisterRawInputDevices(&registration, 1, sizeof(registration)) != FALSE;
}

void raw_removed(HANDLE device, Emit emit) {
    if (device == pad.device) {
        emit('c', 0, 0);
        forget();
    }
}

// Range and non-range caps use the same union offsets for UsageMin and DataIndexMin.
static int index_of(USHORT first, USHORT last, USHORT index, USAGE usage) {
    if (usage < first || usage > last) return NO_INDEX;
    int result = index + usage - first;
    return (unsigned)result < pad.capacity ? result : NO_INDEX;
}

static int value_index(const HIDP_VALUE_CAPS *v, USAGE usage) {
    if (!v->IsRange && v->ReportCount > 1) return NO_INDEX; /* usage value arrays are absent from HidP_GetData */
    return index_of(v->Range.UsageMin, v->IsRange ? v->Range.UsageMax : v->NotRange.Usage,
                    v->Range.DataIndexMin, usage);
}

static int button_index(const HIDP_BUTTON_CAPS *b, USAGE usage) {
    return index_of(b->Range.UsageMin, b->IsRange ? b->Range.UsageMax : b->NotRange.Usage,
                    b->Range.DataIndexMin, usage);
}

static double pixel_scale(const HIDP_VALUE_CAPS *v) {
    double logical = (double)v->LogicalMax - v->LogicalMin;
    double physical = (double)v->PhysicalMax - v->PhysicalMin;
    int exp = (int)(v->UnitsExp & 15);
    if (exp >= 8) exp -= 16;
    if (logical <= 0 || physical <= 0 || v->LogicalMin < 0) return 0;
    double unit = v->Units == 0x11 ? 96.0 / 2.54 : v->Units == 0x13 ? 96.0 : 0;
    return unit * pow(10.0, exp) * physical / logical;
}

static bool map_fields(HIDP_VALUE_CAPS *values, unsigned nv, HIDP_BUTTON_CAPS *buttons, unsigned nb) {
    pad.count = pad.scan = NO_INDEX;
    for (unsigned i = 0; i < nv; ++i) {
        if (values[i].UsagePage == DIGITIZER && (pad.count = value_index(&values[i], COUNT)) >= 0) {
            pad.report_id = values[i].ReportID;
            break;
        }
    }
    if (pad.count < 0) return false;
    for (unsigned i = 0; i < nv; ++i) {
        HIDP_VALUE_CAPS *v = &values[i];
        if (v->ReportID != pad.report_id || v->UsagePage != DIGITIZER) continue;
        int scan = value_index(v, SCAN);
        if (scan >= 0) pad.scan = scan;
        int id = value_index(v, ID);
        if (id < 0) continue;
        if (pad.slots == MAX_CONTACTS) return false;
        Slot slot = {.id = id, .x = -1, .y = -1, .tip = -1, .confident = -1};
        for (unsigned j = 0; j < nv; ++j) {
            HIDP_VALUE_CAPS *axis = &values[j];
            if (axis->ReportID != pad.report_id || axis->LinkCollection != v->LinkCollection || axis->UsagePage != 1) continue;
            int x = value_index(axis, X), y = value_index(axis, Y);
            if (x >= 0) { slot.x = x; slot.sx = pixel_scale(axis); }
            if (y >= 0) { slot.y = y; slot.sy = pixel_scale(axis); }
        }
        for (unsigned j = 0; j < nb; ++j) {
            HIDP_BUTTON_CAPS *b = &buttons[j];
            if (b->ReportID != pad.report_id || b->LinkCollection != v->LinkCollection || b->UsagePage != DIGITIZER) continue;
            int tip = button_index(b, TIP), confident = button_index(b, CONFIDENCE);
            if (tip >= 0) slot.tip = tip;
            if (confident >= 0) slot.confident = confident;
        }
        if (slot.x < 0 || slot.y < 0 || slot.tip < 0 || slot.confident < 0 || !slot.sx || !slot.sy) return false;
        // HID caps need not be returned in wire order. The final hybrid packet
        // can contain fewer valid slots than its descriptor declares.
        unsigned pos = pad.slots++;
        while (pos && pad.slot[pos - 1].id > id) {
            pad.slot[pos] = pad.slot[pos - 1];
            --pos;
        }
        pad.slot[pos] = slot;
    }
    for (int k = 0; k < 3; ++k) {
        pad.buttons[k] = NO_INDEX;
        for (unsigned j = 0; j < nb; ++j) {
            if (buttons[j].ReportID != pad.report_id || buttons[j].UsagePage != 9) continue;
            int idx = button_index(&buttons[j], (USAGE)(1 + k));
            if (idx >= 0) pad.buttons[k] = idx;
        }
    }
    return pad.slots > 0;
}

static bool load_device(HANDLE device) {
    UINT size = 0;
    if (GetRawInputDeviceInfoW(device, RIDI_PREPARSEDDATA, NULL, &size) != 0 || !size) return false;
    pad.descriptor = malloc(size);
    if (!pad.descriptor || GetRawInputDeviceInfoW(device, RIDI_PREPARSEDDATA, pad.descriptor, &size) == (UINT)-1) return false;
    HIDP_CAPS caps;
    if (HidP_GetCaps(pad.descriptor, &caps) != HIDP_STATUS_SUCCESS || caps.UsagePage != DIGITIZER || caps.Usage != TOUCHPAD) return false;
    pad.capacity = caps.NumberInputDataIndices;
    pad.report_size = caps.InputReportByteLength;
    if (!pad.capacity || !caps.NumberInputButtonCaps || !caps.NumberInputValueCaps) return false;
    pad.items = calloc(pad.capacity, sizeof(*pad.items));
    pad.values = calloc(pad.capacity, sizeof(*pad.values));
    USHORT nv = caps.NumberInputValueCaps, nb = caps.NumberInputButtonCaps;
    HIDP_VALUE_CAPS *v = calloc(nv, sizeof(*v));
    HIDP_BUTTON_CAPS *b = calloc(nb, sizeof(*b));
    bool ok = pad.items && pad.values && v && b &&
        HidP_GetValueCaps(HidP_Input, v, &nv, pad.descriptor) == HIDP_STATUS_SUCCESS &&
        HidP_GetButtonCaps(HidP_Input, b, &nb, pad.descriptor) == HIDP_STATUS_SUCCESS &&
        map_fields(v, nv, b, nb);
    free(v);
    free(b);
    return ok;
}

static void decode_data(ULONG length, Emit emit) {
    ULONG *v = pad.values;
    memset(v, 0, pad.capacity * sizeof(*v));
    for (ULONG i = 0; i < length; ++i) {
        if (pad.items[i].DataIndex < pad.capacity) v[pad.items[i].DataIndex] = pad.items[i].RawValue;
    }
    Contact contacts[MAX_CONTACTS];
    for (unsigned i = 0; i < pad.slots; ++i) {
        const Slot *s = &pad.slot[i];
        contacts[i] = (Contact){v[s->id], v[s->x] * s->sx, v[s->y] * s->sy, !!v[s->tip], !!v[s->confident]};
    }
    bool click = false;
    for (int i = 0; i < 3; ++i) {
        if (pad.buttons[i] >= 0 && v[pad.buttons[i]]) click = true;
    }
    gesture_report(&pad.gesture, v[pad.count], pad.scan < 0 ? 0 : v[pad.scan], contacts, pad.slots, click, emit);
}

static void report(BYTE *bytes, DWORD size, Emit emit) {
    if (bytes[0] != pad.report_id) return;
    ULONG length = pad.capacity;
    if (size != pad.report_size ||
        HidP_GetData(HidP_Input, pad.items, &length, pad.descriptor, (char *)bytes, size) != HIDP_STATUS_SUCCESS) {
        gesture_cancel(&pad.gesture, emit);
        return;
    }
    decode_data(length, emit);
}

void raw_input(HRAWINPUT input, Emit emit) {
    UINT size = buffer_size;
    UINT got = buffer ? GetRawInputData(input, RID_INPUT, buffer, &size, sizeof(RAWINPUTHEADER)) : (UINT)-1;
    if (got == (UINT)-1) {
        if (GetRawInputData(input, RID_INPUT, NULL, &size, sizeof(RAWINPUTHEADER)) != 0 || !size) return;
        void *larger = realloc(buffer, size);
        if (!larger) return;
        buffer = larger;
        buffer_size = size;
        got = GetRawInputData(input, RID_INPUT, buffer, &size, sizeof(RAWINPUTHEADER));
    }
    const size_t header = offsetof(RAWINPUT, data.hid.bRawData);
    RAWINPUT *raw = buffer;
    if (got == (UINT)-1 || got < header || raw->header.dwType != RIM_TYPEHID) return;
    if (raw->header.hDevice != pad.device) {
        gesture_cancel(&pad.gesture, emit);
        forget();
        pad.device = raw->header.hDevice;
        pad.ready = load_device(pad.device);
    }
    if (!pad.ready) return;
    RAWHID *hid = &raw->data.hid;
    if (!hid->dwSizeHid || hid->dwCount > (got - header) / hid->dwSizeHid) return;
    for (DWORD i = 0; i < hid->dwCount; ++i) report(hid->bRawData + i * hid->dwSizeHid, hid->dwSizeHid, emit);
}
