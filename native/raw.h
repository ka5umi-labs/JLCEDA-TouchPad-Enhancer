#ifndef TOUCHPAD_RAW_H
#define TOUCHPAD_RAW_H
#include <windows.h>
#include "gesture.h"

bool raw_listen(HWND window, bool enable);
void raw_input(HRAWINPUT input, Emit emit);
void raw_removed(HANDLE device, Emit emit);
#endif
