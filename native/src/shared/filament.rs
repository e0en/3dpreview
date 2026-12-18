// Physical tool numbers are indices. Never compact gaps in a slicer table.
type Slots = Vec<Option<String>>;
const MAX_TOOLS: usize = 255;

#[derive(Clone, Default)]
pub struct Palette {
    pub filament: Slots,
    pub extruder: Slots,
    pub types: Slots,
}

fn put(slots: &mut Slots, i: usize, value: String) {
    if i >= slots.len() {
        slots.resize(i + 1, None);
    }
    slots[i] = Some(value);
}

fn overlay(dest: &mut Slots, source: Slots) {
    dest.resize(dest.len().max(source.len()), None);
    for (i, value) in source.into_iter().enumerate() {
        if let Some(value) = value {
            dest[i] = Some(value);
        }
    }
}

impl Palette {
    pub fn set(dest: &mut Slots, i: usize, value: &str) {
        let value = value.trim().trim_matches('"');
        let hex = value.strip_prefix('#').unwrap_or(value);
        if i < MAX_TOOLS && matches!(hex.len(), 6 | 8) && hex.bytes().all(|c| c.is_ascii_hexdigit())
        {
            put(dest, i, format!("#{}", &hex[..6]));
        }
    }

    pub fn set_type(&mut self, i: usize, kind: &str) {
        let kind = kind.trim().trim_matches('"');
        if i < MAX_TOOLS && !kind.is_empty() {
            put(&mut self.types, i, kind.to_owned());
        }
    }

    pub fn project_settings(&mut self, settings: &serde_json::Value) -> bool {
        if let Some(colors) = settings["filament_colour"].as_array() {
            for (i, color) in colors.iter().take(MAX_TOOLS).enumerate() {
                if let Some(color) = color.as_str() {
                    Self::set(&mut self.filament, i, color);
                }
            }
        }
        if let Some(types) = settings["filament_type"].as_array() {
            for (i, kind) in types.iter().take(MAX_TOOLS).enumerate() {
                if let Some(kind) = kind.as_str() {
                    self.set_type(i, kind);
                }
            }
        }
        settings["filament_is_mixed"]
            .as_array()
            .is_some_and(|flags| flags.iter().any(|flag| flag == 1 || flag == "1"))
    }

    pub fn comment(&mut self, comment: &str) {
        let Some((key, value)) = comment.split_once([':', '=']) else {
            return;
        };
        let key = key.trim();
        let dest = if key.eq_ignore_ascii_case("filament_colour")
            || key.eq_ignore_ascii_case("filament_color")
        {
            &mut self.filament
        } else if key.eq_ignore_ascii_case("extruder_colour")
            || key.eq_ignore_ascii_case("extruder_color")
        {
            // An invalid second nozzle still distinguishes a multi-nozzle table.
            if value.contains([';', ',']) && self.extruder.len() < 2 {
                self.extruder.resize(2, None);
            }
            &mut self.extruder
        } else if key.eq_ignore_ascii_case("filament_type") {
            for (i, kind) in value.split([';', ',']).take(MAX_TOOLS).enumerate() {
                self.set_type(i, kind);
            }
            return;
        } else {
            return;
        };
        for (i, color) in value.split([';', ',']).take(MAX_TOOLS).enumerate() {
            Self::set(dest, i, color);
        }
    }

    pub fn resolve(&self) -> Slots {
        let mut colors = self.filament.clone();
        // A single AMS nozzle color must not replace the first filament.
        if self.extruder.len() != 1 || colors.iter().flatten().count() <= 1 {
            overlay(&mut colors, self.extruder.clone());
        }
        colors
    }

    pub fn overlay(&mut self, inline: Self) {
        overlay(&mut self.filament, inline.filament);
        overlay(&mut self.extruder, inline.extruder);
        overlay(&mut self.types, inline.types);
    }

    pub fn merge_project(&mut self, mut project: Self, mixed: bool) {
        // Mixed projects describe physical spools, while the path may name virtual tools.
        project.filament = project.resolve();
        project.extruder.clear();
        if mixed {
            self.filament = self.resolve();
            self.extruder.clear();
            overlay(&mut self.filament, project.filament);
            overlay(&mut project.types, std::mem::take(&mut self.types));
            self.types = project.types;
        } else {
            project.overlay(std::mem::take(self));
            *self = project;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sparse_tables_keep_ids_and_ignore_invalid_overrides() {
        let mut p = Palette::default();
        p.comment(r##" FILAMENT_COLOR: "#aBC123FF",,001122"##);
        p.comment("filament_type = PLA;;PETG");
        p.comment("extruder_colour = 000000");
        p.comment("filament_colour = invalid;;12345Z");
        assert_eq!(
            p.resolve(),
            [Some("#aBC123".into()), None, Some("#001122".into())]
        );
        assert_eq!(p.types, [Some("PLA".into()), None, Some("PETG".into())]);
        p.comment("extruder_color = 123456;invalid");
        assert_eq!(p.resolve()[0].as_deref(), Some("#123456"));
    }

    #[test]
    fn project_settings_keep_sparse_physical_tools() {
        for flag in [serde_json::json!(1), serde_json::json!("1")] {
            let mut p = Palette::default();
            assert!(p.project_settings(&serde_json::json!({
                "filament_colour": [null, "#ABCDEF80"],
                "filament_type": ["", "PLA"],
                "filament_is_mixed": [0, flag]
            })));
            assert_eq!(p.resolve(), [None, Some("#ABCDEF".into())]);
            assert_eq!(p.types, [None, Some("PLA".into())]);
        }
    }

    #[test]
    fn mixed_project_colors_win_but_inline_types_always_win() {
        let mut project = Palette::default();
        project.comment("filament_colour = ABCDEF;123456");
        project.comment("filament_type = ABS;PLA");
        for mixed in [false, true] {
            let mut p = Palette::default();
            p.comment("extruder_color = 000000;invalid");
            p.comment("filament_type = PETG");
            p.merge_project(project.clone(), mixed);
            assert_eq!(
                p.resolve()[0].as_deref(),
                Some(if mixed { "#ABCDEF" } else { "#000000" })
            );
            assert_eq!(p.resolve()[1].as_deref(), Some("#123456"));
            assert_eq!(p.types, [Some("PETG".into()), Some("PLA".into())]);
        }
    }
}
