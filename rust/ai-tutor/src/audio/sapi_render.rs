//! Windows SAPI speech rendered into memory for the headset, never to a device.
//! The speech owner chooses the voice and rate exactly as for this computer.

/// The 16-bit PCM payload, skipping a RIFF/WAVE header if one was written.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn pcm_payload(bytes: &[u8]) -> &[u8] {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return bytes;
    }
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let size = u32::from_le_bytes([bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]]);
        let body = at + 8;
        let size = usize::try_from(size).unwrap_or(usize::MAX);
        if &bytes[at..at + 4] == b"data" {
            return &bytes[body..bytes.len().min(body.saturating_add(size))];
        }
        at = body.saturating_add(size).saturating_add(size & 1);
    }
    &[]
}

/// At most `limit` whole little-endian samples.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn samples(bytes: &[u8], limit: usize) -> Vec<i16> {
    pcm_payload(bytes)
        .chunks_exact(2)
        .take(limit)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect()
}

#[cfg(windows)]
pub(crate) use platform::Render;

#[cfg(windows)]
mod platform {
    use anyhow::Result;
    use windows::{
        Win32::{
            Foundation::HGLOBAL,
            Media::{
                Audio::{WAVE_FORMAT_PCM, WAVEFORMATEX},
                Speech::*,
            },
            System::Com::{
                CLSCTX_ALL, CoCreateInstance, IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
                StructuredStorage::CreateStreamOnHGlobal,
            },
        },
        core::{GUID, PCWSTR},
    };

    /// SPDFID_WaveFormatEx from sapi.h, which the Windows crate does not carry.
    const WAVE_FORMAT_ID: GUID = GUID::from_u128(0xc31adbae_527f_4ff5_a230_f62bb61ff70c);

    /// A second voice that speaks into a memory stream at the headset's rate.
    pub(crate) struct Render {
        voice: ISpVoice,
        memory: IStream,
        _output: ISpStream,
    }

    impl Render {
        /// Runs on the speech owner thread, which has already initialized COM.
        pub(crate) fn start(
            token: &ISpObjectToken,
            rate: i32,
            text: &str,
            sample_rate: u32,
        ) -> Result<Self> {
            unsafe {
                let voice: ISpVoice = CoCreateInstance(&SpVoice, None, CLSCTX_ALL)?;
                voice.SetVoice(token)?;
                voice.SetRate(rate)?;
                let memory = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
                let output: ISpStream = CoCreateInstance(&SpStream, None, CLSCTX_ALL)?;
                let format = WAVEFORMATEX {
                    wFormatTag: WAVE_FORMAT_PCM as u16,
                    nChannels: 1,
                    nSamplesPerSec: sample_rate,
                    nAvgBytesPerSec: sample_rate * 2,
                    nBlockAlign: 2,
                    wBitsPerSample: 16,
                    cbSize: 0,
                };
                output.SetBaseStream(&memory, &WAVE_FORMAT_ID, &format)?;
                voice.SetOutput(&output, false)?;
                let wide: Vec<u16> = text
                    .encode_utf16()
                    .filter(|unit| *unit != 0)
                    .chain(Some(0))
                    .collect();
                voice.Speak(
                    PCWSTR(wide.as_ptr()),
                    (SPF_ASYNC.0 | SPF_IS_NOT_XML.0 | SPF_PURGEBEFORESPEAK.0) as u32,
                    None,
                )?;
                Ok(Self {
                    voice,
                    memory,
                    _output: output,
                })
            }
        }

        pub(crate) fn done(&self) -> Result<bool> {
            unsafe {
                let mut status = SPVOICESTATUS::default();
                self.voice.GetStatus(&mut status, std::ptr::null_mut())?;
                Ok(status.dwRunningState == SPRS_DONE.0 as u32)
            }
        }

        pub(crate) fn cancel(&self) {
            unsafe {
                let _ = self
                    .voice
                    .Speak(PCWSTR::null(), SPF_PURGEBEFORESPEAK.0 as u32, None);
            }
        }

        /// The finished audio, at most `limit` samples; the voice is released.
        pub(crate) fn samples(self, limit: usize) -> Result<Vec<i16>> {
            unsafe {
                let mut stat = STATSTG::default();
                self.memory.Stat(&mut stat, STATFLAG_NONAME)?;
                // Room for a header SAPI may write before the samples.
                let bound = limit.saturating_mul(2).saturating_add(4096);
                let size = usize::try_from(stat.cbSize).map_or(bound, |size| size.min(bound));
                self.memory.Seek(0, STREAM_SEEK_SET, None)?;
                let mut bytes = vec![0u8; size];
                let mut read = 0u32;
                self.memory
                    .Read(
                        bytes.as_mut_ptr().cast(),
                        u32::try_from(size).unwrap_or(u32::MAX),
                        Some(&mut read),
                    )
                    .ok()?;
                bytes.truncate(read as usize);
                Ok(super::samples(&bytes, limit))
            }
        }
    }
}

// Nothing renders on other platforms; the owner never holds one there.
#[cfg(not(windows))]
pub(crate) enum Render {}

#[cfg(not(windows))]
impl Render {
    pub(crate) fn done(&self) -> anyhow::Result<bool> {
        match *self {}
    }
    pub(crate) fn cancel(&self) {
        match *self {}
    }
    pub(crate) fn samples(self, _: usize) -> anyhow::Result<Vec<i16>> {
        match self {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rendered_audio_keeps_raw_pcm_and_skips_a_wave_header() {
        let raw: Vec<u8> = [1i16, -2, 300, i16::MIN]
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        assert_eq!(samples(&raw, 10), vec![1, -2, 300, i16::MIN]);
        assert_eq!(samples(&raw, 2), vec![1, -2]);
        // An odd trailing byte is not half a sample.
        assert_eq!(samples(&raw[..7], 10), vec![1, -2, 300]);
        let mut wave = b"RIFF\0\0\0\0WAVE".to_vec();
        wave.extend(b"fmt \x03\0\0\0abc\0");
        wave.extend(b"data");
        wave.extend(&(raw.len() as u32).to_le_bytes());
        wave.extend(&raw);
        wave.extend(b"LIST\x02\0\0\0zz");
        assert_eq!(samples(&wave, 10), vec![1, -2, 300, i16::MIN]);
        assert!(samples(b"RIFF\0\0\0\0WAVEfmt \xff\xff\xff\xff", 10).is_empty());
        assert!(samples(b"RIFF\0\0\0\0WAVE", 10).is_empty());
    }
}
