#![windows_subsystem = "windows"]
#![allow(non_snake_case, non_camel_case_types)]

use std::env;
use std::ffi::{c_void, OsStr};
use std::fs::File;
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::process::Command;
use std::ptr::null_mut;
use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};

const CLSCTX_LOCAL_SERVER: u32 = 4;
const REGCLS_MULTIPLEUSE: u32 = 1;
const DROPEFFECT_COPY: u32 = 1;
const CF_HDROP: u16 = 15;
const DVASPECT_CONTENT: u32 = 1;
const TYMED_HGLOBAL: u32 = 1;
const WM_TIMER: u32 = 0x0113;

const S_OK: i32 = 0;
const CLASS_E_NOAGGREGATION: i32 = -2147221232; // 0x80040110
const E_NOINTERFACE: i32 = -2147467262; // 0x80004002
const E_FAIL: i32 = -2147467259; // 0x80004005

#[repr(C)]
#[derive(Copy, Clone)]
struct GUID {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

// {8D7E4A62-5F3C-4B9E-9A1D-3C8F7E2B6104}
const CLSID_DROP_TARGET: GUID = GUID {
    data1: 0x8D7E4A62,
    data2: 0x5F3C,
    data3: 0x4B9E,
    data4: [0x9A, 0x1D, 0x3C, 0x8F, 0x7E, 0x2B, 0x61, 0x04],
};

const IID_IUNKNOWN: GUID = GUID {
    data1: 0x00000000,
    data2: 0x0000,
    data3: 0x0000,
    data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
};

const IID_ICLASS_FACTORY: GUID = GUID {
    data1: 0x00000001,
    data2: 0x0000,
    data3: 0x0000,
    data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
};

const IID_IDROP_TARGET: GUID = GUID {
    data1: 0x00000122,
    data2: 0x0000,
    data3: 0x0000,
    data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
};

#[repr(C)]
#[derive(Copy, Clone)]
struct POINTL {
    x: i32,
    y: i32,
}

#[repr(C)]
struct FORMATETC {
    cf_format: u16,
    ptd: *mut c_void,
    dw_aspect: u32,
    lindex: i32,
    tymed: u32,
}

#[repr(C)]
struct STGMEDIUM {
    tymed: u32,
    h_global: *mut c_void,
    p_unk_for_release: *mut c_void,
}

#[repr(C)]
struct MSG {
    hwnd: *mut c_void,
    message: u32,
    w_param: usize,
    l_param: isize,
    time: u32,
    pt: POINTL,
}

#[repr(C)]
struct IDataObjectVtbl {
    QueryInterface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    AddRef: unsafe extern "system" fn(*mut c_void) -> u32,
    Release: unsafe extern "system" fn(*mut c_void) -> u32,
    GetData: unsafe extern "system" fn(*mut c_void, *const FORMATETC, *mut STGMEDIUM) -> i32,
}

#[repr(C)]
struct IClassFactoryVtbl {
    QueryInterface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    AddRef: unsafe extern "system" fn(*mut c_void) -> u32,
    Release: unsafe extern "system" fn(*mut c_void) -> u32,
    CreateInstance: unsafe extern "system" fn(*mut c_void, *mut c_void, *const GUID, *mut *mut c_void) -> i32,
    LockServer: unsafe extern "system" fn(*mut c_void, i32) -> i32,
}

#[repr(C)]
struct IDropTargetVtbl {
    QueryInterface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    AddRef: unsafe extern "system" fn(*mut c_void) -> u32,
    Release: unsafe extern "system" fn(*mut c_void) -> u32,
    DragEnter: unsafe extern "system" fn(*mut c_void, *mut c_void, u32, POINTL, *mut u32) -> i32,
    DragOver: unsafe extern "system" fn(*mut c_void, u32, POINTL, *mut u32) -> i32,
    DragLeave: unsafe extern "system" fn(*mut c_void) -> i32,
    Drop: unsafe extern "system" fn(*mut c_void, *mut c_void, u32, POINTL, *mut u32) -> i32,
}

#[repr(C)]
struct ComObject<V> {
    vtbl: *const V,
    refs: AtomicU32,
}

#[link(name = "ole32")]
extern "system" {
    fn OleInitialize(pvReserved: *mut c_void) -> i32;
    fn OleUninitialize();
    fn CoRegisterClassObject(
        rclsid: *const GUID,
        pUnk: *mut c_void,
        dwClsContext: u32,
        flags: u32,
        lpdwRegister: *mut u32,
    ) -> i32;
    fn CoRevokeClassObject(dwRegister: u32) -> i32;
    fn ReleaseStgMedium(pmedium: *mut STGMEDIUM);
    fn CoCreateGuid(pguid: *mut GUID) -> i32;
}

#[link(name = "shell32")]
extern "system" {
    fn DragQueryFileW(hDrop: *mut c_void, iFile: u32, lpszFile: *mut u16, cch: u32) -> u32;
}

#[link(name = "user32")]
extern "system" {
    fn GetMessageW(lpMsg: *mut MSG, hWnd: *mut c_void, wMsgFilterMin: u32, wMsgFilterMax: u32) -> i32;
    fn TranslateMessage(lpMsg: *const MSG) -> i32;
    fn DispatchMessageW(lpMsg: *const MSG) -> isize;
    fn PostQuitMessage(nExitCode: i32);
    fn SetTimer(hWnd: *mut c_void, nIDEvent: usize, uElapse: u32, lpTimerFunc: *mut c_void) -> usize;
    fn KillTimer(hWnd: *mut c_void, uIDEvent: usize) -> i32;
    fn CreateWindowExW(
        dwExStyle: u32,
        lpClassName: *const u16,
        lpWindowName: *const u16,
        dwStyle: u32,
        x: i32,
        y: i32,
        nWidth: i32,
        nHeight: i32,
        hWndParent: *mut c_void,
        hMenu: *mut c_void,
        hInstance: *mut c_void,
        lpParam: *mut c_void,
    ) -> *mut c_void;
    fn DestroyWindow(hWnd: *mut c_void) -> i32;
}

static MESSAGE_HWND: AtomicIsize = AtomicIsize::new(0);
const EXIT_TIMER_ID: usize = 1;

fn eq_guid(a: &GUID, b: &GUID) -> bool {
    a.data1 == b.data1 && a.data2 == b.data2 && a.data3 == b.data3 && a.data4 == b.data4
}

fn schedule_exit(delay_ms: u32) {
    let hwnd = MESSAGE_HWND.load(Ordering::Acquire) as *mut c_void;
    if !hwnd.is_null() {
        unsafe {
            SetTimer(hwnd, EXIT_TIMER_ID, delay_ms.max(50), null_mut());
        }
    }
}

fn wide_z(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain(Some(0)).collect()
}

fn new_guid_string() -> String {
    let mut guid = GUID {
        data1: 0,
        data2: 0,
        data3: 0,
        data4: [0; 8],
    };
    unsafe {
        if CoCreateGuid(&mut guid) == S_OK {
            return format!(
                "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
                guid.data1,
                guid.data2,
                guid.data3,
                guid.data4[0],
                guid.data4[1],
                guid.data4[2],
                guid.data4[3],
                guid.data4[4],
                guid.data4[5],
                guid.data4[6],
                guid.data4[7],
            );
        }
    }
    let pid = std::process::id();
    format!("{:08x}-0000-4000-8000-000000000001", pid)
}

unsafe fn extract_drop_paths(data_obj: *mut c_void) -> Vec<String> {
    let mut result = Vec::new();
    if data_obj.is_null() {
        return result;
    }

    let vtbl = *(data_obj as *const *const IDataObjectVtbl);
    if vtbl.is_null() {
        return result;
    }

    let fmt = FORMATETC {
        cf_format: CF_HDROP,
        ptd: null_mut(),
        dw_aspect: DVASPECT_CONTENT,
        lindex: -1,
        tymed: TYMED_HGLOBAL,
    };
    let mut medium = STGMEDIUM {
        tymed: 0,
        h_global: null_mut(),
        p_unk_for_release: null_mut(),
    };

    let hr = ((*vtbl).GetData)(data_obj, &fmt, &mut medium);
    if hr < 0 {
        return result;
    }

    let h_drop = medium.h_global;
    if !h_drop.is_null() {
        let count = DragQueryFileW(h_drop, u32::MAX, null_mut(), 0);
        for index in 0..count {
            let len = DragQueryFileW(h_drop, index, null_mut(), 0);
            if len == 0 {
                continue;
            }
            let mut buffer = vec![0u16; (len as usize) + 1];
            let copied = DragQueryFileW(h_drop, index, buffer.as_mut_ptr(), buffer.len() as u32);
            if copied > 0 {
                let path = String::from_utf16_lossy(&buffer[..(copied as usize)]);
                if !path.is_empty() {
                    result.push(path);
                }
            }
        }
    }

    ReleaseStgMedium(&mut medium);
    result
}

fn resolve_app_executable() -> Option<PathBuf> {
    if let Ok(override_exe) = env::var("HEIC2JPG_APP_EXE") {
        let candidate = PathBuf::from(override_exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let exe_dir = env::current_exe().ok()?.parent()?.to_path_buf();
    if let Some(parent_dir) = exe_dir.parent() {
        let parent_exe = parent_dir.join("HEIC2JPG.exe");
        if parent_exe.is_file() {
            return Some(parent_exe);
        }
    }
    let sibling_exe = exe_dir.join("HEIC2JPG.exe");
    if sibling_exe.is_file() {
        return Some(sibling_exe);
    }
    None
}

fn launch_main_app(paths: &[String]) {
    if paths.is_empty() {
        return;
    }
    let Some(app_exe) = resolve_app_executable() else {
        return;
    };

    let batch_path = env::temp_dir().join(format!("heic2jpg-batch-{}.txt", new_guid_string()));
    let Ok(mut file) = File::create(&batch_path) else {
        return;
    };
    for path in paths {
        if writeln!(file, "{}", path).is_err() {
            return;
        }
    }
    if file.flush().is_err() {
        return;
    }
    drop(file);

    let _ = Command::new(app_exe)
        .arg("--convert-list")
        .arg(&batch_path)
        .spawn();
}

unsafe extern "system" fn factory_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> i32 {
    if ppv.is_null() || riid.is_null() {
        return E_FAIL;
    }
    if eq_guid(&*riid, &IID_IUNKNOWN) || eq_guid(&*riid, &IID_ICLASS_FACTORY) {
        factory_add_ref(this);
        *ppv = this;
        return S_OK;
    }
    *ppv = null_mut();
    E_NOINTERFACE
}

unsafe extern "system" fn factory_add_ref(this: *mut c_void) -> u32 {
    let obj = &*(this as *const ComObject<IClassFactoryVtbl>);
    obj.refs.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn factory_release(this: *mut c_void) -> u32 {
    let obj = &*(this as *const ComObject<IClassFactoryVtbl>);
    let prev = obj.refs.fetch_sub(1, Ordering::Release);
    if prev == 1 {
        std::sync::atomic::fence(Ordering::Acquire);
        drop(Box::from_raw(this as *mut ComObject<IClassFactoryVtbl>));
        return 0;
    }
    prev - 1
}

unsafe extern "system" fn factory_create_instance(
    _this: *mut c_void,
    p_unk_outer: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> i32 {
    if ppv.is_null() || riid.is_null() {
        return E_FAIL;
    }
    if !p_unk_outer.is_null() {
        *ppv = null_mut();
        return CLASS_E_NOAGGREGATION;
    }
    if eq_guid(&*riid, &IID_IUNKNOWN) || eq_guid(&*riid, &IID_IDROP_TARGET) {
        let target = Box::new(ComObject {
            vtbl: &DROP_TARGET_VTBL,
            refs: AtomicU32::new(1),
        });
        *ppv = Box::into_raw(target) as *mut c_void;
        schedule_exit(10_000);
        return S_OK;
    }
    *ppv = null_mut();
    E_NOINTERFACE
}

unsafe extern "system" fn factory_lock_server(_this: *mut c_void, _f_lock: i32) -> i32 {
    S_OK
}

unsafe extern "system" fn target_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> i32 {
    if ppv.is_null() || riid.is_null() {
        return E_FAIL;
    }
    if eq_guid(&*riid, &IID_IUNKNOWN) || eq_guid(&*riid, &IID_IDROP_TARGET) {
        target_add_ref(this);
        *ppv = this;
        return S_OK;
    }
    *ppv = null_mut();
    E_NOINTERFACE
}

unsafe extern "system" fn target_add_ref(this: *mut c_void) -> u32 {
    let obj = &*(this as *const ComObject<IDropTargetVtbl>);
    obj.refs.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn target_release(this: *mut c_void) -> u32 {
    let obj = &*(this as *const ComObject<IDropTargetVtbl>);
    let prev = obj.refs.fetch_sub(1, Ordering::Release);
    if prev == 1 {
        std::sync::atomic::fence(Ordering::Acquire);
        drop(Box::from_raw(this as *mut ComObject<IDropTargetVtbl>));
        return 0;
    }
    prev - 1
}

unsafe extern "system" fn target_drag_enter(
    _this: *mut c_void,
    _p_data_obj: *mut c_void,
    _grf_key_state: u32,
    _pt: POINTL,
    pdw_effect: *mut u32,
) -> i32 {
    if !pdw_effect.is_null() {
        *pdw_effect = DROPEFFECT_COPY;
    }
    S_OK
}

unsafe extern "system" fn target_drag_over(
    _this: *mut c_void,
    _grf_key_state: u32,
    _pt: POINTL,
    pdw_effect: *mut u32,
) -> i32 {
    if !pdw_effect.is_null() {
        *pdw_effect = DROPEFFECT_COPY;
    }
    S_OK
}

unsafe extern "system" fn target_drag_leave(_this: *mut c_void) -> i32 {
    S_OK
}

unsafe extern "system" fn target_drop(
    _this: *mut c_void,
    p_data_obj: *mut c_void,
    _grf_key_state: u32,
    _pt: POINTL,
    pdw_effect: *mut u32,
) -> i32 {
    if !pdw_effect.is_null() {
        *pdw_effect = DROPEFFECT_COPY;
    }
    let paths = extract_drop_paths(p_data_obj);
    launch_main_app(&paths);
    schedule_exit(350);
    S_OK
}

static FACTORY_VTBL: IClassFactoryVtbl = IClassFactoryVtbl {
    QueryInterface: factory_qi,
    AddRef: factory_add_ref,
    Release: factory_release,
    CreateInstance: factory_create_instance,
    LockServer: factory_lock_server,
};

static DROP_TARGET_VTBL: IDropTargetVtbl = IDropTargetVtbl {
    QueryInterface: target_qi,
    AddRef: target_add_ref,
    Release: target_release,
    DragEnter: target_drag_enter,
    DragOver: target_drag_over,
    DragLeave: target_drag_leave,
    Drop: target_drop,
};

fn main() {
    unsafe {
        let hr_ole = OleInitialize(null_mut());
        if hr_ole < 0 {
            std::process::exit(hr_ole);
        }

        let class_name = wide_z("STATIC");
        let window_name = wide_z("HEIC2JPG-Shell");
        let hwnd_message = (-3isize) as *mut c_void; // HWND_MESSAGE
        let hwnd = CreateWindowExW(
            0,
            class_name.as_ptr(),
            window_name.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            hwnd_message,
            null_mut(),
            null_mut(),
            null_mut(),
        );
        if !hwnd.is_null() {
            MESSAGE_HWND.store(hwnd as isize, Ordering::Release);
            SetTimer(hwnd, EXIT_TIMER_ID, 10_000, null_mut());
        }

        let factory = Box::into_raw(Box::new(ComObject {
            vtbl: &FACTORY_VTBL,
            refs: AtomicU32::new(1),
        }));
        let mut cookie: u32 = 0;
        let hr_reg = CoRegisterClassObject(
            &CLSID_DROP_TARGET,
            factory as *mut c_void,
            CLSCTX_LOCAL_SERVER,
            REGCLS_MULTIPLEUSE,
            &mut cookie,
        );
        if hr_reg < 0 {
            factory_release(factory as *mut c_void);
            if !hwnd.is_null() {
                DestroyWindow(hwnd);
            }
            OleUninitialize();
            std::process::exit(hr_reg);
        }

        let mut msg = MSG {
            hwnd: null_mut(),
            message: 0,
            w_param: 0,
            l_param: 0,
            time: 0,
            pt: POINTL { x: 0, y: 0 },
        };
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if msg.message == WM_TIMER && msg.w_param == EXIT_TIMER_ID {
                KillTimer(hwnd, EXIT_TIMER_ID);
                PostQuitMessage(0);
                continue;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        CoRevokeClassObject(cookie);
        factory_release(factory as *mut c_void);
        if !hwnd.is_null() {
            MESSAGE_HWND.store(0, Ordering::Release);
            DestroyWindow(hwnd);
        }
        OleUninitialize();
    }
}
