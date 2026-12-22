// Aim for 40 ms and spread the remaining rows across equal batches.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn next_shadow_rows(previous: u32, elapsed_ms: f64, remaining: u32) -> u32 {
    let capacity = ((f64::from(previous) * 40. / elapsed_ms.max(1.)) as u32).max(1);
    remaining.div_ceil(remaining.div_ceil(capacity).max(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn balance_remaining_rows_within_frame_budget() {
        assert_eq!(next_shadow_rows(8, 10., 65), 22);
        assert_eq!(next_shadow_rows(8, 400., 65), 1);
        assert_eq!(next_shadow_rows(8, 0., 7), 7);
        assert_eq!(next_shadow_rows(8, 10., 0), 0);
    }
}
