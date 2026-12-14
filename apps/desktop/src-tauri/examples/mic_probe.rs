//! Diagnostic: lists input devices and records 4 s from the default one, printing levels.
//! Run: cargo run --release --example mic_probe
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::{Arc, Mutex};

fn main() {
    let host = cpal::default_host();
    println!("host: {:?}", host.id());
    for d in host.input_devices().unwrap() {
        let name = d.description().map(|x| x.name().to_string()).unwrap_or_default();
        println!("input: {name} | {:?}", d.default_input_config().map(|c| (c.sample_rate(), c.channels(), c.sample_format())));
    }
    let dev = host.default_input_device().expect("no default input");
    println!("default: {}", dev.description().map(|x| x.name().to_string()).unwrap_or_default());
    let cfg = dev.default_input_config().unwrap();
    let ch = cfg.channels() as usize;
    let buf = Arc::new(Mutex::new(Vec::<f32>::new()));
    let b2 = buf.clone();
    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => dev.build_input_stream::<f32, _, _>(cfg.config(), move |d: &[f32], _| {
            b2.lock().unwrap().extend(d.chunks(ch).map(|f| f.iter().sum::<f32>() / ch as f32));
        }, |e| eprintln!("err {e}"), None),
        cpal::SampleFormat::I16 => dev.build_input_stream::<i16, _, _>(cfg.config(), move |d: &[i16], _| {
            b2.lock().unwrap().extend(d.chunks(ch).map(|f| f.iter().map(|&s| s as f32 / 32768.0).sum::<f32>() / ch as f32));
        }, |e| eprintln!("err {e}"), None),
        f => panic!("format {f:?}"),
    }.unwrap();
    stream.play().unwrap();
    let rate = cfg.sample_rate() as usize;
    for sec in 0..4 {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let b = buf.lock().unwrap();
        let start = sec * rate;
        let s = &b[start.min(b.len())..((sec + 1) * rate).min(b.len())];
        let rms = (s.iter().map(|v| v * v).sum::<f32>() / s.len().max(1) as f32).sqrt();
        let peak = s.iter().fold(0f32, |m, v| m.max(v.abs()));
        let zeros = s.iter().filter(|v| **v == 0.0).count();
        println!("second {sec}: samples={} rms={rms:.5} peak={peak:.5} exact_zeros={zeros}", s.len());
    }
}
