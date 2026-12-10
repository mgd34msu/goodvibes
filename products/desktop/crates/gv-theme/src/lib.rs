//! Exact GoodVibes visual design tokens ported 1:1 from
//! `products/webui/src/styles/{tokens,materials,density}.css` and
//! `packages/engine/platform/src/platform/presentation`.
//!
//! Pure data crate with zero GUI framework dependency so headless tests,
//! theme contrast checks, and the GPUI renderer all share one source of truth.

use serde::{Deserialize, Serialize};

/// RGBA color encoded in `0xRRGGBBAA` plus helper conversion to normalized channels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RgbaColor {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl RgbaColor {
    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b, a: 255 }
    }

    pub const fn rgba(r: u8, g: u8, b: u8, alpha_pct: f32) -> Self {
        let a = (alpha_pct * 255.0 + 0.5) as u8;
        Self { r, g, b, a }
    }

    pub const fn hex(rgb: u32) -> Self {
        Self {
            r: ((rgb >> 16) & 0xFF) as u8,
            g: ((rgb >> 8) & 0xFF) as u8,
            b: (rgb & 0xFF) as u8,
            a: 255,
        }
    }

    pub const fn to_u32_rgba(self) -> u32 {
        ((self.r as u32) << 24)
            | ((self.g as u32) << 16)
            | ((self.b as u32) << 8)
            | (self.a as u32)
    }

    /// Relative luminance (WCAG 2.1) for contrast checks.
    pub fn relative_luminance(self) -> f64 {
        fn channel(c: u8) -> f64 {
            let s = (c as f64) / 255.0;
            if s <= 0.03928 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        }
        0.2126 * channel(self.r) + 0.7152 * channel(self.g) + 0.0722 * channel(self.b)
    }

    /// WCAG contrast ratio between two opaque colors.
    pub fn contrast_ratio(self, other: Self) -> f64 {
        let l1 = self.relative_luminance();
        let l2 = other.relative_luminance();
        let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
        (hi + 0.05) / (lo + 0.05)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    #[default]
    Dark,
    Light,
    Neon,
}

impl ThemeMode {
    pub fn next(self) -> Self {
        match self {
            Self::Dark => Self::Light,
            Self::Light => Self::Neon,
            Self::Neon => Self::Dark,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Dark => "Dark",
            Self::Light => "Light",
            Self::Neon => "Neon",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Density {
    #[default]
    Comfortable,
    Compact,
}

/// Resolved spacing/sizing metrics driven by `Density` so toggling Comfortable
/// vs. Compact in Settings visibly tightens rows, nav items, and chat density.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DensityMetrics {
    pub nav_py: f32,
    pub row_py: f32,
    pub row_px: f32,
    pub page_pad_x: f32,
    pub page_pad_y: f32,
    pub msg_gap: f32,
    pub bubble_px: f32,
    pub bubble_py: f32,
    pub section_gap: f32,
}

impl Density {
    pub const fn metrics(self) -> DensityMetrics {
        match self {
            Self::Comfortable => DensityMetrics {
                nav_py: 7.0,
                row_py: 10.0,
                row_px: 14.0,
                page_pad_x: 24.0,
                page_pad_y: 20.0,
                msg_gap: 20.0,
                bubble_px: 16.0,
                bubble_py: 11.0,
                section_gap: 16.0,
            },
            Self::Compact => DensityMetrics {
                nav_py: 5.0,
                row_py: 7.0,
                row_px: 12.0,
                page_pad_x: 18.0,
                page_pad_y: 14.0,
                msg_gap: 14.0,
                bubble_px: 13.0,
                bubble_py: 8.0,
                section_gap: 12.0,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ThemeTokens {
    // Surfaces & Materials (Two-Material Rule: flat pages, frosted glass popovers)
    pub canvas: RgbaColor,
    pub sidebar: RgbaColor,
    pub surface: RgbaColor,
    pub surface_2: RgbaColor,
    /// Subtle hover fill distinct from active/selected `surface_2`.
    pub hover: RgbaColor,
    pub glass: RgbaColor,
    pub glass_solid: RgbaColor,
    pub scrim: RgbaColor,
    pub code: RgbaColor,

    // Borders
    pub line: RgbaColor,
    pub line_strong: RgbaColor,

    // Text
    pub text: RgbaColor,
    pub text_2: RgbaColor,
    pub text_3: RgbaColor,

    // Brand & Interactive
    pub primary_bg: RgbaColor,
    pub primary_fg: RgbaColor,
    pub accent: RgbaColor,
    pub accent_2: RgbaColor,
    pub accent_soft: RgbaColor,
    pub on_accent: RgbaColor,
    pub spark_from: RgbaColor,
    pub spark_to: RgbaColor,

    // Semantic status ("status in form, not paint")
    pub ok: RgbaColor,
    pub ok_soft: RgbaColor,
    pub warn: RgbaColor,
    pub warn_soft: RgbaColor,
    pub bad: RgbaColor,
    pub bad_soft: RgbaColor,
    pub info: RgbaColor,
    pub info_soft: RgbaColor,
}

impl ThemeTokens {
    pub const fn for_mode(mode: ThemeMode) -> Self {
        match mode {
            ThemeMode::Dark => Self::dark(),
            ThemeMode::Light => Self::light(),
            ThemeMode::Neon => Self::neon(),
        }
    }

    pub const fn dark() -> Self {
        Self {
            canvas: RgbaColor::hex(0x15161b),
            sidebar: RgbaColor::hex(0x111216),
            surface: RgbaColor::hex(0x1c1d23),
            surface_2: RgbaColor::hex(0x24252d),
            hover: RgbaColor::rgba(255, 255, 255, 0.055),
            glass: RgbaColor::rgba(28, 29, 36, 0.92),
            glass_solid: RgbaColor::hex(0x1c1d23),
            scrim: RgbaColor::rgba(6, 7, 10, 0.55),
            code: RgbaColor::hex(0x101115),

            line: RgbaColor::rgba(255, 255, 255, 0.07),
            line_strong: RgbaColor::rgba(255, 255, 255, 0.13),

            text: RgbaColor::hex(0xececf1),
            text_2: RgbaColor::hex(0xc3c4cc),
            text_3: RgbaColor::hex(0x9a9ba3),

            primary_bg: RgbaColor::hex(0xececf1),
            primary_fg: RgbaColor::hex(0x15161b),
            accent: RgbaColor::hex(0x5ee0e6),
            accent_2: RgbaColor::hex(0xd18cf5),
            accent_soft: RgbaColor::rgba(94, 224, 230, 0.12),
            on_accent: RgbaColor::hex(0x15161b),
            spark_from: RgbaColor::hex(0x5ee0e6),
            spark_to: RgbaColor::hex(0xd18cf5),

            ok: RgbaColor::hex(0x7ddcae),
            ok_soft: RgbaColor::rgba(125, 220, 174, 0.12),
            warn: RgbaColor::hex(0xf0b660),
            warn_soft: RgbaColor::rgba(240, 182, 96, 0.12),
            bad: RgbaColor::hex(0xf2767e),
            bad_soft: RgbaColor::rgba(242, 118, 126, 0.12),
            info: RgbaColor::hex(0x7aa7f5),
            info_soft: RgbaColor::rgba(122, 167, 245, 0.12),
        }
    }

    pub const fn light() -> Self {
        Self {
            canvas: RgbaColor::hex(0xf7f7f8),
            sidebar: RgbaColor::hex(0xefeff2),
            surface: RgbaColor::hex(0xffffff),
            surface_2: RgbaColor::hex(0xebebef),
            hover: RgbaColor::rgba(0, 0, 0, 0.045),
            glass: RgbaColor::rgba(255, 255, 255, 0.94),
            glass_solid: RgbaColor::hex(0xffffff),
            scrim: RgbaColor::rgba(20, 20, 28, 0.25),
            code: RgbaColor::hex(0xf3f3f6),

            line: RgbaColor::rgba(0, 0, 0, 0.07),
            line_strong: RgbaColor::rgba(0, 0, 0, 0.13),

            text: RgbaColor::hex(0x1c1d22),
            text_2: RgbaColor::hex(0x45464f),
            text_3: RgbaColor::hex(0x65656e),

            primary_bg: RgbaColor::hex(0x1c1d22),
            primary_fg: RgbaColor::hex(0xffffff),
            accent: RgbaColor::hex(0x00717a),
            accent_2: RgbaColor::hex(0x9a32c4),
            accent_soft: RgbaColor::rgba(0, 122, 131, 0.10),
            on_accent: RgbaColor::hex(0xffffff),
            spark_from: RgbaColor::hex(0x008e99),
            spark_to: RgbaColor::hex(0x9a32c4),

            ok: RgbaColor::hex(0x1f7444),
            ok_soft: RgbaColor::rgba(34, 129, 76, 0.10),
            warn: RgbaColor::hex(0x8c5b00),
            warn_soft: RgbaColor::rgba(154, 100, 0, 0.10),
            bad: RgbaColor::hex(0xbe3039),
            bad_soft: RgbaColor::rgba(200, 50, 60, 0.10),
            info: RgbaColor::hex(0x2e61c6),
            info_soft: RgbaColor::rgba(46, 98, 200, 0.10),
        }
    }

    pub const fn neon() -> Self {
        Self {
            canvas: RgbaColor::hex(0x08080f),
            sidebar: RgbaColor::hex(0x0a0a14),
            surface: RgbaColor::hex(0x10101e),
            surface_2: RgbaColor::hex(0x161c2e),
            hover: RgbaColor::rgba(0, 255, 255, 0.07),
            glass: RgbaColor::rgba(12, 10, 28, 0.94),
            glass_solid: RgbaColor::hex(0x0c0a1c),
            scrim: RgbaColor::rgba(4, 2, 12, 0.60),
            code: RgbaColor::hex(0x06060c),

            line: RgbaColor::rgba(0, 255, 255, 0.18),
            line_strong: RgbaColor::rgba(0, 255, 255, 0.38),

            text: RgbaColor::hex(0xf8fbff),
            text_2: RgbaColor::hex(0xa7b7d8),
            text_3: RgbaColor::hex(0x7583a4),

            primary_bg: RgbaColor::hex(0x00dede),
            primary_fg: RgbaColor::hex(0x090717),
            accent: RgbaColor::hex(0x00dede),
            accent_2: RgbaColor::hex(0xff00ff),
            accent_soft: RgbaColor::rgba(0, 255, 255, 0.12),
            on_accent: RgbaColor::hex(0x090717),
            spark_from: RgbaColor::hex(0x00ffff),
            spark_to: RgbaColor::hex(0xff00ff),

            ok: RgbaColor::hex(0x38ff8b),
            ok_soft: RgbaColor::rgba(56, 255, 139, 0.12),
            warn: RgbaColor::hex(0xffcc66),
            warn_soft: RgbaColor::rgba(255, 204, 102, 0.12),
            bad: RgbaColor::hex(0xff6ac8),
            bad_soft: RgbaColor::rgba(255, 106, 200, 0.12),
            info: RgbaColor::hex(0x8da2ff),
            info_soft: RgbaColor::rgba(141, 162, 255, 0.12),
        }
    }
}

/// Shared layout geometry tokens matching `products/webui`.
pub mod layout {
    pub const SIDEBAR_WIDTH_PX: f32 = 260.0;
    pub const SIDEBAR_RAIL_WIDTH_PX: f32 = 56.0;
    pub const HEADER_HEIGHT_PX: f32 = 48.0;
    pub const READING_COLUMN_MAX_WIDTH_PX: f32 = 720.0;
    pub const FLEET_DRAWER_WIDTH_PX: f32 = 440.0;
    pub const AUTO_COLLAPSE_PANEL_THRESHOLD_PX: f32 = 400.0;
    pub const AUTO_COLLAPSE_PINNED_MIN_REMAINING_PX: f32 = 880.0;
}

/// The 16 shared GoodVibes presentation glyphs.
pub mod glyphs {
    pub const SUCCESS: &str = "✓";
    pub const FAILURE: &str = "✕";
    pub const PENDING: &str = "•";
    pub const ACTIVE: &str = "●";
    pub const IDLE: &str = "◌";
    pub const INFO: &str = "○";
    pub const WARN: &str = "⚠";
    pub const BLOCKED: &str = "⊘";
    pub const SKIPPED: &str = "◇";
    pub const REVIEW: &str = "◈";
    pub const RETRY: &str = "↻";
    pub const HANDOFF: &str = "⇢";
    pub const REFERENCE: &str = "↗";
    pub const PARTIAL: &str = "◐";
    pub const DUAL_PANE: &str = "◆";
    pub const STAR: &str = "★";
    pub const SPARK: &str = "✦";
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primary_text_meets_wcag_aa_contrast_across_all_themes() {
        for mode in [ThemeMode::Dark, ThemeMode::Light, ThemeMode::Neon] {
            let t = ThemeTokens::for_mode(mode);
            assert!(
                t.text.contrast_ratio(t.canvas) >= 4.5,
                "{mode:?} primary text contrast below 4.5:1"
            );
            assert!(
                t.text_2.contrast_ratio(t.canvas) >= 4.5,
                "{mode:?} secondary text contrast below 4.5:1"
            );
            assert!(
                t.primary_fg.contrast_ratio(t.primary_bg) >= 4.5,
                "{mode:?} primary button contrast below 4.5:1"
            );
        }
    }
}
