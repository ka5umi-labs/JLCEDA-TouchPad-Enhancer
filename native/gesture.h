#ifndef TOUCHPAD_GESTURE_H
#define TOUCHPAD_GESTURE_H

#include <stdbool.h>
#include <stdint.h>

#define MAX_CONTACTS 5

typedef struct {
    uint32_t id;
    double x, y;  /* physical distance converted to CSS pixels */
    bool tip, confident;
} Contact;

typedef void (*Emit)(char kind, double x, double y);

typedef struct {
    unsigned remaining, used;
    uint32_t scan;
    Contact frame[MAX_CONTACTS];
    uint32_t id1, id2;
    double x, y, span;
    double reference_x, reference_y, reference_span;
    double initial_pair_x, initial_pair_y; /* oriented by contact ID at touchdown */
    char mode;  /* 0 = no pair, 'b' = below motion threshold, 'p' or 'z' */
} Gesture;

void gesture_cancel(Gesture *g, Emit emit);
void gesture_report(Gesture *g, unsigned count, uint32_t scan, const Contact *slots,
                    unsigned slot_count, bool clicked, Emit emit);
#endif
