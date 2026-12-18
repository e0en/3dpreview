// Sweep distances are in millimetres. Both legs point in the print direction.
use glam::DVec2;
use std::f64::consts::PI;

pub const RADIUS: f64 = 1.25;
pub const MAX_TRIM: f64 = 0.45;
pub const STEP: f64 = PI / 12.;
pub const CAP_ANGLES: [f64; 2] = [PI / 4., 7. * PI / 16.];

pub fn collar_fraction(width: f64, length: f64) -> f64 {
    0.25_f64.min(0.5 * width / length)
}

pub struct Corner {
    pub angle: f64,
    pub trim: f64,
}

impl Corner {
    pub fn new(incoming: DVec2, outgoing: DVec2, width: f64) -> Self {
        let angle = incoming
            .perp_dot(outgoing)
            .abs()
            .atan2(incoming.dot(outgoing));
        let trim = (RADIUS * width)
            .min(MAX_TRIM * incoming.length())
            .min(MAX_TRIM * outgoing.length());
        Self { angle, trim }
    }

    pub fn steps(&self, minimum: usize) -> usize {
        minimum.max((self.angle / STEP).ceil() as usize)
    }

    // Skip shallow turns whose midpoint deviates by at most five micrometres.
    pub fn surface_steps(&self) -> Option<usize> {
        (self.angle > STEP || 0.5 * self.trim * (self.angle / 2.).sin() > 0.005)
            .then(|| self.steps(2))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn either_short_leg_limits_rounding() {
        let short = 0.2 * DVec2::X;
        for corner in [
            Corner::new(short, DVec2::Y, 0.4),
            Corner::new(DVec2::Y, short, 0.4),
        ] {
            assert!((corner.trim - 0.09).abs() < 1e-12);
            assert_eq!(corner.surface_steps(), Some(6));
        }
    }

    #[test]
    fn shallow_turns_depend_on_physical_deviation() {
        let outgoing = DVec2::from_angle(STEP / 2.);
        assert_eq!(
            Corner::new(DVec2::X, outgoing, 0.4).surface_steps(),
            Some(2)
        );
        assert_eq!(
            Corner::new(DVec2::X, outgoing * 0.1, 0.4).surface_steps(),
            None
        );
        let threshold = Corner {
            angle: STEP,
            trim: 0.01,
        };
        assert_eq!(threshold.surface_steps(), None);
        assert_eq!(threshold.steps(1), 1);
    }

    #[test]
    fn collar_stops_at_a_quarter_of_short_paths() {
        assert_eq!(collar_fraction(0.4, 0.1), 0.25);
        assert_eq!(collar_fraction(0.4, 2.), 0.1);
    }
}
