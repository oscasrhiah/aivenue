#!/usr/bin/env python3
"""Small X11 actions for attention-check.mjs, through the system's libX11 and libXtst (no extra packages).

  x11.py hints <window>            the window's hint flags (256: it asks for attention)
  x11.py iconify <window>          minimise it
  x11.py activate <window>         bring it to the front, as the dock does
  x11.py close <window>            ask it to close, as its close button does
  x11.py key <name> [<name> ...]   press these keys one after the other (Escape, space, Left, shift+Tab)
Window ids as xprop prints them (0x3a00003).
"""
import ctypes, sys, time
from ctypes import POINTER, Structure, Union, byref, c_char_p, c_int, c_long, c_ubyte, c_uint, c_ulong, c_void_p

X = ctypes.cdll.LoadLibrary('libX11.so.6')
X.XOpenDisplay.restype = c_void_p
X.XOpenDisplay.argtypes = [c_char_p]
X.XDefaultRootWindow.restype = c_ulong
X.XDefaultRootWindow.argtypes = [c_void_p]
X.XDefaultScreen.restype = c_int
X.XDefaultScreen.argtypes = [c_void_p]
X.XInternAtom.restype = c_ulong
X.XInternAtom.argtypes = [c_void_p, c_char_p, c_int]
X.XSync.argtypes = [c_void_p, c_int]
X.XGetWMHints.restype = POINTER(c_long)
X.XGetWMHints.argtypes = [c_void_p, c_ulong]
X.XIconifyWindow.argtypes = [c_void_p, c_ulong, c_int]


class ClientMessage(Structure):
    _fields_ = [('type', c_int), ('serial', c_ulong), ('send_event', c_int), ('display', c_void_p), ('window', c_ulong),
                ('message_type', c_ulong), ('format', c_int), ('data', c_long * 5)]


class Event(Union):
    _fields_ = [('client', ClientMessage), ('pad', c_long * 24)]


X.XSendEvent.argtypes = [c_void_p, c_ulong, c_int, c_long, POINTER(Event)]

d = X.XOpenDisplay(None)
if not d:
    sys.exit('cannot open the X display')
root = X.XDefaultRootWindow(d)


def tell(window, message, *data):
    """A request to the window manager about a window (EWMH): sent to the root window."""
    e = Event()
    e.client.type = 33  # ClientMessage
    e.client.send_event = 1
    e.client.display = d
    e.client.window = window
    e.client.message_type = X.XInternAtom(d, message.encode(), 0)
    e.client.format = 32
    for i, v in enumerate(data):
        e.client.data[i] = v
    # SubstructureRedirectMask | SubstructureNotifyMask
    X.XSendEvent(d, root, 0, (1 << 20) | (1 << 19), byref(e))
    X.XSync(d, 0)


what, args = sys.argv[1], sys.argv[2:]
if what == 'hints':
    h = X.XGetWMHints(d, int(args[0], 16))
    print(h[0] if h else 0)
elif what == 'iconify':
    X.XIconifyWindow(d, int(args[0], 16), X.XDefaultScreen(d))
    X.XSync(d, 0)
elif what == 'activate':
    tell(int(args[0], 16), '_NET_ACTIVE_WINDOW', 2, 0, 0)  # 2: asked for by the user (a pager)
elif what == 'close':
    tell(int(args[0], 16), '_NET_CLOSE_WINDOW', 0, 2)
elif what == 'key':
    T = ctypes.cdll.LoadLibrary('libXtst.so.6')
    X.XStringToKeysym.restype = c_ulong
    X.XStringToKeysym.argtypes = [c_char_p]
    X.XKeysymToKeycode.restype = c_ubyte
    X.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
    T.XTestFakeKeyEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
    for name in args:
        codes = [X.XKeysymToKeycode(d, X.XStringToKeysym(k.encode())) for k in name.replace('shift+', 'Shift_L+').split('+')]
        if not all(codes):
            sys.exit('no key called ' + name)
        for code, down in [(c, 1) for c in codes] + [(c, 0) for c in reversed(codes)]:
            T.XTestFakeKeyEvent(d, code, down, 0)
            X.XSync(d, 0)
            time.sleep(0.08)
        time.sleep(0.25)
else:
    sys.exit(__doc__)
