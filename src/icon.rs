#[cfg(all(windows, feature = "desktop"))]
use std::io::Cursor;

#[cfg(all(windows, feature = "desktop"))]
pub const ICON_PNG_BYTES: &[u8] = include_bytes!("../assets/icon.png");
pub const ICON_SVG: &str = include_str!("../assets/icon.svg");
pub const ICON_ICO_BYTES: &[u8] = include_bytes!("../assets/icon.ico");

/// Decode the embedded 256x256 PNG icon into a native `tao::window::Icon`.
#[cfg(all(windows, feature = "desktop"))]
pub fn load_window_icon() -> Option<tao::window::Icon> {
    let decoder = png::Decoder::new(Cursor::new(ICON_PNG_BYTES));
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let bytes = buf[..info.buffer_size()].to_vec();
    tao::window::Icon::from_rgba(bytes, info.width, info.height).ok()
}
