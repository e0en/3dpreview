// Render work in submission order so equal-depth samples keep the first strand.
pub const DIVISIONS: u32 = 64;
pub struct Budget {
    costs: [f32; DIVISIONS as usize],
    estimate: f32,
}
impl Default for Budget {
    fn default() -> Self {
        Self {
            costs: [0.; DIVISIONS as usize],
            estimate: 4.,
        }
    }
}
impl Budget {
    pub fn end(&self, first: u32) -> u32 {
        let mut ms = 0.;
        for i in first..DIVISIONS {
            let measured = self.costs[i as usize];
            ms += if measured > 0. {
                measured
            } else {
                self.estimate
            };
            if i > first && ms > 32. {
                return i;
            }
        }
        DIVISIONS
    }
    pub fn record(&mut self, first: u32, end: u32, elapsed_ms: f64) {
        let cost = (elapsed_ms.max(1.) / f64::from(end - first)) as f32;
        self.costs[first as usize..end as usize].fill(cost);
        self.estimate = cost.max(2.);
    }
    #[cfg(target_arch = "wasm32")]
    pub fn begin_msaa(&mut self) {
        for cost in &mut self.costs {
            *cost *= 2.;
        }
    }
}

// Aim for 40 ms and spread the remaining rows across equal batches.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn next_shadow_rows(previous: u32, elapsed_ms: f64, remaining: u32) -> u32 {
    let capacity = ((f64::from(previous) * 40. / elapsed_ms.max(1.)) as u32).max(1);
    remaining.div_ceil(remaining.div_ceil(capacity).max(1))
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn refinement_batches(frame_ms: f64) -> u32 {
    if frame_ms <= 1000. / 60. {
        0
    } else {
        ((frame_ms / 100.).ceil() as u32).min(8)
    }
}
