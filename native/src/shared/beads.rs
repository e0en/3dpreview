// Sample every 64th ring across the entire mesh, including run boundaries.
// Invalid rings still consume their position in the sampling sequence.
#[derive(Default)]
pub(crate) struct Beads {
    ring: usize,
    heights: Vec<f64>,
    aspects: Vec<f64>,
}

impl Beads {
    pub fn sample(&mut self, measure: impl FnOnce() -> Option<(f64, f64)>) {
        if self.ring.is_multiple_of(64)
            && let Some((aspect, height)) = measure()
        {
            self.heights.push(height);
            self.aspects.push(aspect);
        }
        self.ring += 1;
    }

    // Median aspect and height are independent. The median width can differ
    // from the product of these medians when the extrusion width varies.
    pub fn statistics(self) -> Option<[f64; 2]> {
        fn median(mut values: Vec<f64>) -> f64 {
            let n = values.len();
            let (lower, middle, _) = values.select_nth_unstable_by(n / 2, f64::total_cmp);
            if n.is_multiple_of(2) {
                let previous = lower.iter().copied().max_by(f64::total_cmp).unwrap();
                (previous + *middle) * 0.5
            } else {
                *middle
            }
        }
        (!self.heights.is_empty()).then(|| [median(self.aspects), median(self.heights)])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_samples_do_not_shift_the_stride() {
        let mut beads = Beads::default();
        for i in 0..=128 {
            beads.sample(|| match i {
                0 => None,
                64 => Some((2., 0.25)),
                128 => Some((4., 0.125)),
                _ => panic!("unexpected ring {i}"),
            });
        }
        assert_eq!(beads.statistics(), Some([3., 0.1875]));
        assert_eq!(Beads::default().statistics(), None);
    }
}
