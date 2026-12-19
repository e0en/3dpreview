#[path = "../../native/src/shared/camera.rs"]
#[allow(dead_code)]
mod camera;

// The native scene already supplies the model-dependent axis lengths.
#[unsafe(no_mangle)]
pub extern "C" fn direction(az: f64, el: f64, axis: usize, component: usize) -> f64 {
    camera::axes(az, el)[axis][component]
}
