#ifndef TOUCHPAD_LAUNCH_H
#define TOUCHPAD_LAUNCH_H
#include <windows.h>
#include <stdbool.h>
bool launch_registered(void);
bool launch_register(bool enable);
void launch_offer(HWND window);
#endif
