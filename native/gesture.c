#include "gesture.h"
#include <math.h>
#include <string.h>

void gesture_cancel(Gesture *g, Emit emit) {
    if (g->mode) emit('c', 0, 0);
    *g = (Gesture){0};
}

static void finish_frame(Gesture *g, Emit emit) {
    const Contact *pair[2];
    unsigned fingers = 0;
    for (unsigned i = 0; i < g->used; ++i) {
        const Contact *contact = &g->frame[i];
        if (!contact->tip) continue;
        if (!contact->confident || fingers == 2) {
            gesture_cancel(g, emit);
            return;
        }
        pair[fingers++] = contact;
    }
    if (fingers != 2) {
        if (g->mode) emit('e', 0, 0);
        g->mode = 0;
        return;
    }
    unsigned first = pair[0]->id < pair[1]->id ? 0 : 1;
    const Contact *a = pair[first], *b = pair[1 - first];
    if (a->id == b->id) {
        gesture_cancel(g, emit);
        return;
    }
    double x = (a->x + b->x) * 0.5, y = (a->y + b->y) * 0.5;
    double pair_x = b->x - a->x, pair_y = b->y - a->y;
    double span = fmax(1.0, hypot(pair_x, pair_y));
    if (!g->mode || g->id1 != a->id || g->id2 != b->id) {
        if (g->mode) emit('e', 0, 0);
        emit('b', 0, 0);
        g->mode = 'b';
        g->id1 = a->id;
        g->id2 = b->id;
        g->reference_x = x; g->reference_y = y; g->reference_span = span;
        g->initial_pair_x = pair_x; g->initial_pair_y = pair_y;
    } else {
        double dx = x - g->x, dy = y - g->y;
        if (g->mode == 'b') {
            double travel = hypot(dx, dy), spread = fabs(span - g->span);
            // Resolve a tiny common translation early when the two contacts
            // agree. Isolated jitter, rotation or pinch keeps the noise floor.
            if (fmax(travel, spread) < 2.0) {
                if (travel < 0.4 ||
                    hypot(pair_x - g->initial_pair_x, pair_y - g->initial_pair_y) > 0.75 * travel) return;
            }
            g->mode = spread > travel * 1.3 ? 'z' : 'p';
        } else {
            // Reconsider pan versus pinch over a few pixels. Uneven touchdown
            // or a deliberate pinch after a pan must not latch the wrong mode.
            double travel = hypot(x - g->reference_x, y - g->reference_y);
            double spread = fabs(span - g->reference_span);
            if (fmax(travel, spread) >= 4.0) {
                if (spread > travel * 1.6) g->mode = 'z';
                if (travel > spread * 1.6) g->mode = 'p';
                g->reference_x = x; g->reference_y = y; g->reference_span = span;
            }
        }
        if (g->mode == 'p' && (dx || dy)) emit('p', dx, dy);
        if (g->mode == 'z' && span != g->span) emit('z', log(span / g->span), 0);
    }
    g->x = x;
    g->y = y;
    g->span = span;
}

void gesture_report(Gesture *g, unsigned count, uint32_t scan, const Contact *slots,
                    unsigned slot_count, bool clicked, Emit emit) {
    if (clicked || count > MAX_CONTACTS || (g->remaining && !count && g->scan != scan)) {
        gesture_cancel(g, emit);
        return;
    }
    if (count || !g->remaining) {
        if (g->remaining) gesture_cancel(g, emit); /* lost continuation */
        g->scan = scan;
        g->remaining = count;
        g->used = 0;
    }
    unsigned take = slot_count < g->remaining ? slot_count : g->remaining;
    memcpy(g->frame + g->used, slots, take * sizeof(*slots));
    g->used += take;
    g->remaining -= take;
    if (!g->remaining) finish_frame(g, emit);
}
