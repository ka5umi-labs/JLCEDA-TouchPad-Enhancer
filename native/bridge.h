#ifndef TOUCHPAD_BRIDGE_H
#define TOUCHPAD_BRIDGE_H
#include <winsock2.h>
#include "raw.h"

#define BRIDGE_SOCKET (WM_APP + 1)
#define BRIDGE_DROP   (WM_APP + 2)
#define BRIDGE_TIMER  1
bool bridge_start(HWND window, const char *key);
void bridge_socket(SOCKET socket, LPARAM event);
void bridge_expire(void);
void bridge_drop(void);
void bridge_stop(void);
bool bridge_streaming(void);
void bridge_emit(char kind, double x, double y);
#endif
