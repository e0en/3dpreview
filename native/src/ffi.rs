// Pointer ownership, lengths and synchronization are specified in fdm_preview.h.
use crate::{Feature, Model, Renderer, View};
use anyhow::{Context, Result, bail, ensure};
use std::{
    cell::RefCell,
    ffi::{CStr, CString, c_char},
    panic::{AssertUnwindSafe, catch_unwind},
    ptr, slice,
};

pub struct FdmPreview {
    model: Model,
    renderer: Option<Renderer>,
    pixels: Vec<u8>,
}
thread_local! {static ERROR:RefCell<CString>=RefCell::default();}

fn guard<T: Default>(op: impl FnOnce() -> Result<T>) -> T {
    let error = match catch_unwind(AssertUnwindSafe(op)) {
        Ok(Ok(value)) => return value,
        Ok(Err(e)) => format!("{e:#}"),
        Err(_) => "internal preview error".to_owned(),
    };
    ERROR.with_borrow_mut(|s| *s = CString::new(error.replace('\0', "?")).unwrap_or_default());
    T::default()
}
#[unsafe(no_mangle)]
pub extern "C" fn fdm_error() -> *const c_char {
    ERROR.with_borrow(|s| s.as_ptr())
}
#[unsafe(no_mangle)]
pub extern "C" fn fdm_create() -> *mut FdmPreview {
    guard(|| {
        Ok(Box::into_raw(Box::new(FdmPreview {
            model: Model::default(),
            renderer: None,
            pixels: Vec::new(),
        })))
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_destroy(ctx: *mut FdmPreview) {
    guard(|| {
        if !ctx.is_null() {
            drop(unsafe { Box::from_raw(ctx) });
        }
        Ok(())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_clear(ctx: *mut FdmPreview) -> i32 {
    guard(|| {
        let ctx = unsafe { ctx.as_mut() }.context("null handle")?;
        ctx.model = Model::default();
        ctx.pixels = Vec::new();
        if let Some(renderer) = &ctx.renderer {
            renderer.clear_cache();
        }
        Ok(1)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_load(
    ctx: *mut FdmPreview,
    bytes: *const u8,
    len: usize,
    plate: *const c_char,
) -> i32 {
    guard(|| {
        let ctx = unsafe { ctx.as_mut() }.context("null handle")?;
        ensure!(!bytes.is_null() && len <= 1 << 30, "invalid file buffer");
        let plate = if plate.is_null() {
            None
        } else {
            Some(unsafe { CStr::from_ptr(plate) }.to_str()?)
        };
        ctx.model = Model::from_bytes(unsafe { slice::from_raw_parts(bytes, len) }, plate)?;
        Ok(1)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_push_path(
    ctx: *mut FdmPreview,
    xyz: *const f64,
    count: usize,
    width: f64,
    height: f64,
    tool: u8,
    feature: i32,
    layer: usize,
) -> i32 {
    guard(|| {
        let ctx = unsafe { ctx.as_mut() }.context("null handle")?;
        ensure!(
            !xyz.is_null() && xyz.is_aligned() && count <= isize::MAX as usize / 24,
            "invalid path buffer"
        );
        let feature = match feature {
            0 => Feature::Other,
            1 => Feature::Wall,
            2 => Feature::Skin,
            3 => Feature::Support,
            4 => Feature::Tower,
            5 => Feature::Brim,
            _ => bail!("invalid feature"),
        };
        ctx.model.push_path(
            unsafe { slice::from_raw_parts(xyz.cast(), count) },
            width,
            height,
            tool,
            feature,
            layer,
        )?;
        Ok(1)
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_layer_count(ctx: *const FdmPreview) -> usize {
    guard(|| {
        Ok(unsafe { ctx.as_ref() }
            .context("null handle")?
            .model
            .layers()
            .len())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_tools(
    ctx: *const FdmPreview,
    tools: *mut u8,
    capacity: usize,
) -> usize {
    guard(|| {
        let values = unsafe { ctx.as_ref() }
            .context("null handle")?
            .model
            .tools();
        if capacity >= values.len() && !values.is_empty() {
            ensure!(!tools.is_null(), "null tool buffer");
            unsafe { ptr::copy_nonoverlapping(values.as_ptr(), tools, values.len()) };
        }
        Ok(values.len())
    })
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_render(
    ctx: *mut FdmPreview,
    width: u32,
    height: u32,
    json: *const c_char,
    rgba: *mut u8,
    capacity: usize,
) -> i32 {
    guard(|| {
        let ctx = unsafe { ctx.as_mut() }.context("null handle")?;
        let len = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .context("size overflow")?;
        ensure!(
            len > 0 && !rgba.is_null() && len <= capacity && len <= isize::MAX as usize,
            "invalid output buffer"
        );
        let mut view = unsafe { parse_view(json) }?;
        view.width = width;
        view.height = height;
        if ctx.renderer.is_none() {
            ctx.renderer = Some(pollster::block_on(Renderer::new())?);
        }
        ctx.renderer
            .as_ref()
            .unwrap()
            .render_into(&ctx.model, &view, &mut ctx.pixels)?;
        unsafe { ptr::copy_nonoverlapping(ctx.pixels.as_ptr(), rgba, len) };
        Ok(1)
    })
}

unsafe fn parse_view(json: *const c_char) -> Result<View> {
    if json.is_null() {
        return Ok(View::default());
    }
    Ok(serde_json::from_slice(
        unsafe { CStr::from_ptr(json) }.to_bytes(),
    )?)
}

#[cfg(unix)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_render_sections_png(
    fd: i32,
    view_json: *const c_char,
    output: *const c_char,
) -> i32 {
    use std::{
        ffi::OsStr,
        fs::File,
        io::BufReader,
        os::{fd::BorrowedFd, unix::ffi::OsStrExt},
    };

    guard(|| {
        ensure!(
            fd >= 0 && !output.is_null(),
            "invalid section descriptor or output path"
        );
        let path = OsStr::from_bytes(unsafe { CStr::from_ptr(output) }.to_bytes());
        let view = unsafe { parse_view(view_json) }?;
        let input = unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?;
        // Read the cached geometry while the driver initializes the device.
        // Join even on failure so the borrowed input is idle when we return.
        let (model, renderer) = std::thread::scope(|scope| {
            let load = scope.spawn(move || {
                Model::from_sections(BufReader::with_capacity(256 * 1024, File::from(input)))
            });
            let renderer = pollster::block_on(Renderer::for_paths(true));
            (load.join(), renderer)
        });
        let model = model.map_err(|_| anyhow::anyhow!("section reader failed"))??;
        model.write_png(&renderer?, &view, path)?;
        Ok(1)
    })
}

#[cfg(unix)]
#[test]
fn invalid_sections_leave_the_callers_descriptor_open() -> Result<()> {
    use std::{
        io::{Read, Write},
        os::{fd::AsRawFd, unix::net::UnixStream},
    };

    let (mut input, mut source) = UnixStream::pair()?;
    source.write_all(b"badmagic")?;
    let result = unsafe { fdm_render_sections_png(input.as_raw_fd(), ptr::null(), c"".as_ptr()) };
    assert_eq!(result, 0);
    assert_eq!(
        unsafe { CStr::from_ptr(fdm_error()) },
        c"invalid section header"
    );
    source.write_all(b"x")?;
    let mut byte = [0];
    input.read_exact(&mut byte)?;
    assert_eq!(byte, *b"x");
    Ok(())
}

unsafe fn slice_settings(json: *const c_char) -> Result<crate::slice::SliceSettings> {
    if json.is_null() {
        return Ok(Default::default());
    }
    Ok(serde_json::from_slice(
        unsafe { CStr::from_ptr(json) }.to_bytes(),
    )?)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_slice_file(
    ctx: *mut FdmPreview,
    bytes: *const u8,
    len: usize,
    filename: *const c_char,
    settings: *const c_char,
) -> i32 {
    guard(|| {
        let ctx = unsafe { ctx.as_mut() }.context("null handle")?;
        ensure!(
            !bytes.is_null() && len <= 200 << 20 && !filename.is_null(),
            "invalid mesh buffer or filename"
        );
        let name = unsafe { CStr::from_ptr(filename) }.to_str()?;
        ctx.model =
            Model::slice_file(unsafe { slice::from_raw_parts(bytes, len) }, name, unsafe {
                slice_settings(settings)
            }?)?;
        Ok(1)
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_slice_mesh(
    ctx: *mut FdmPreview,
    xyz: *const f64,
    triangles: usize,
    settings: *const c_char,
) -> i32 {
    guard(|| {
        let ctx = unsafe { ctx.as_mut() }.context("null handle")?;
        ensure!(
            !xyz.is_null() && xyz.is_aligned() && (1..=4_000_000).contains(&triangles),
            "invalid triangle buffer"
        );
        ctx.model = Model::slice_mesh(
            unsafe { slice::from_raw_parts(xyz.cast(), triangles) },
            unsafe { slice_settings(settings) }?,
        )?;
        Ok(1)
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fdm_slice_obj(
    ctx: *mut FdmPreview,
    obj: *const u8,
    len: usize,
    mtl: *const u8,
    mtl_len: usize,
    settings: *const c_char,
) -> i32 {
    guard(|| {
        let ctx = unsafe { ctx.as_mut() }.context("null handle")?;
        ensure!(
            !obj.is_null() && !mtl.is_null() && len <= 200 << 20 && mtl_len <= 4 << 20,
            "Invalid OBJ or MTL buffer."
        );
        ctx.model = unsafe {
            Model::slice_obj(
                slice::from_raw_parts(obj, len),
                slice::from_raw_parts(mtl, mtl_len),
                slice_settings(settings)?,
            )?
        };
        Ok(1)
    })
}
