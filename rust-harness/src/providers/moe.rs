use std::fs::File;
use std::io::Read;
use std::path::Path;
use regex::Regex;

#[derive(Debug, Clone)]
pub struct MoeDetectionResult {
    pub is_moe: bool,
    pub engine: &'static str,
    pub reason: String,
}

const MOE_ARCHITECTURES: &[&str] = &[
    "inkling2_loop",
    "qwen2_moe",
    "qwen3_moe",
    "deepseek2",
    "deepseek3",
    "mixtral",
    "dbrx",
    "granite_moe",
];

pub fn detect_if_moe(model_name: &str, model_path: Option<&Path>) -> MoeDetectionResult {
    if let Some(p) = model_path {
        if p.exists() {
            if let Ok(meta) = inspect_gguf_header_strings(p) {
                let lower = meta.to_ascii_lowercase();
                for arch in MOE_ARCHITECTURES {
                    if lower.contains(arch) {
                        return MoeDetectionResult {
                            is_moe: true,
                            engine: "strata",
                            reason: format!("gguf_architecture:{arch}"),
                        };
                    }
                }
                if lower.contains("expert_count") || lower.contains("expert_used_count") {
                    return MoeDetectionResult {
                        is_moe: true,
                        engine: "strata",
                        reason: "gguf_expert_metadata".to_string(),
                    };
                }
            }
        }
    }

    let re = Regex::new(r"(?i)\b(inkling|mixtral|moe|deepseek-v[23]|dbrx|qwen.*moe)\b").unwrap();
    if re.is_match(model_name) {
        return MoeDetectionResult {
            is_moe: true,
            engine: "strata",
            reason: "pattern_match".to_string(),
        };
    }

    MoeDetectionResult {
        is_moe: false,
        engine: "llama",
        reason: "default_dense".to_string(),
    }
}

fn inspect_gguf_header_strings(path: &Path) -> Result<String, std::io::Error> {
    let mut f = File::open(path)?;
    let mut buf = vec![0u8; 64 * 1024];
    let n = f.read(&mut buf)?;
    if n < 4 || &buf[0..4] != b"GGUF" {
        return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&buf[..n]).into_owned())
}

pub fn normalize_strata_model_id(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| raw.to_string());
    let lower = base.to_ascii_lowercase();
    if let Some(stripped) = lower.strip_suffix(".gguf") {
        stripped.to_string()
    } else {
        lower
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_moe_and_normalizes_id() {
        assert!(detect_if_moe("Inkling-2-Mini-UD-Q4_K_M.gguf", None).is_moe);
        assert!(!detect_if_moe("Llama-3.1-8B-Instruct.gguf", None).is_moe);
        assert_eq!(
            normalize_strata_model_id(r"C:\models\Inkling-2-Mini-UD-Q4_K_M.gguf"),
            "inkling-2-mini-ud-q4_k_m"
        );
    }
}
