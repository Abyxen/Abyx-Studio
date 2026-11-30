use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone)]
pub struct PathGuard {
    approved_roots: Vec<PathBuf>,
}

impl PathGuard {
    pub fn new(approved_roots: Vec<PathBuf>) -> Self {
        let canonical = approved_roots
            .into_iter()
            .map(|p| std::fs::canonicalize(&p).unwrap_or(p))
            .collect();
        Self {
            approved_roots: canonical,
        }
    }

    pub fn primary_root(&self) -> &Path {
        self.approved_roots
            .first()
            .map(PathBuf::as_path)
            .unwrap_or_else(|| Path::new("."))
    }

    pub fn resolve_safe_path(&self, raw_path: &str) -> Result<PathBuf, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("Path cannot be empty".to_string());
        }

        let candidate = Path::new(trimmed);
        for comp in candidate.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(format!("Path traversal blocked: '{trimmed}'"));
            }
            if let Component::Normal(os) = comp {
                let s = os.to_string_lossy();
                if s.eq_ignore_ascii_case(".git") {
                    return Err(format!("Protected .git path blocked: '{trimmed}'"));
                }
            }
        }

        let joined = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            self.primary_root().join(candidate)
        };

        let resolved = if joined.exists() {
            std::fs::canonicalize(&joined).map_err(|e| format!("Failed to resolve path: {e}"))?
        } else {
            let parent = joined
                .parent()
                .ok_or_else(|| "Invalid target parent directory".to_string())?;
            if parent.exists() {
                let canon_parent = std::fs::canonicalize(parent)
                    .map_err(|e| format!("Failed to resolve parent directory: {e}"))?;
                let file_name = joined
                    .file_name()
                    .ok_or_else(|| "Invalid file name".to_string())?;
                canon_parent.join(file_name)
            } else {
                joined
            }
        };

        let inside = self
            .approved_roots
            .iter()
            .any(|root| resolved.starts_with(root));
        if !inside {
            return Err(format!(
                "Path '{trimmed}' is outside approved workspace roots"
            ));
        }

        Ok(resolved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_traversal_and_git() {
        let tmp = std::env::temp_dir().join("abyx_rust_pg_test");
        let _ = std::fs::create_dir_all(&tmp);
        let guard = PathGuard::new(vec![tmp.clone()]);
        assert!(guard.resolve_safe_path("../secret.txt").is_err());
        assert!(guard.resolve_safe_path(".git/config").is_err());
        assert!(guard.resolve_safe_path("notes.txt").is_ok());
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
