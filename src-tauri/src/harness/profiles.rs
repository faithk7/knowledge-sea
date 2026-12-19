use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use url::Url;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type")]
pub enum BackendConfig {
    #[serde(rename = "dsh", rename_all = "camelCase")]
    Dsh {
        id: String,
        binary: String,
        dsh_profile: String,
        approval_policy: ApprovalPolicy,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_mode: Option<String>,
        #[serde(default)]
        article_workspace_write: bool,
        provider: String,
        api: DshApi,
        base_url: String,
        api_key_env: String,
        use_dsh_credentials: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning: Option<Reasoning>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        patch_path: Option<String>,
    },
    #[serde(rename = "deepseek-api", rename_all = "camelCase")]
    DeepseekApi {
        id: String,
        base_url: String,
        api_key_env: String,
    },
    #[serde(rename = "openai-compatible", rename_all = "camelCase")]
    OpenAiCompatible {
        id: String,
        base_url: String,
        api_key_env: String,
    },
}

impl BackendConfig {
    pub fn id(&self) -> &str {
        match self {
            Self::Dsh { id, .. }
            | Self::DeepseekApi { id, .. }
            | Self::OpenAiCompatible { id, .. } => id,
        }
    }
    pub fn base_url(&self) -> &str {
        match self {
            Self::Dsh { base_url, .. }
            | Self::DeepseekApi { base_url, .. }
            | Self::OpenAiCompatible { base_url, .. } => base_url,
        }
    }
    pub fn api_key_env(&self) -> &str {
        match self {
            Self::Dsh { api_key_env, .. }
            | Self::DeepseekApi { api_key_env, .. }
            | Self::OpenAiCompatible { api_key_env, .. } => api_key_env,
        }
    }
    pub fn backend_type(&self) -> &'static str {
        match self {
            Self::Dsh { .. } => "dsh",
            Self::DeepseekApi { .. } => "deepseek-api",
            Self::OpenAiCompatible { .. } => "openai-compatible",
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalPolicy {
    Ask,
    Never,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum DshApi {
    #[serde(rename = "anthropic-messages")]
    AnthropicMessages,
    #[serde(rename = "openai-completions")]
    OpenAiCompletions,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Reasoning {
    Off,
    High,
    Max,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessProfile {
    pub id: String,
    pub adapter: String,
    pub backend: BackendConfig,
    pub model: String,
    pub timeout_sec: u64,
    pub idle_timeout_sec: Option<u64>,
    pub thinking: bool,
    pub context_budget_chars: usize,
    pub tools: HarnessTools,
    pub defaults: HarnessDefaults,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessTools {
    pub web_search: WebSearchTool,
    pub read_url: ReadUrlTool,
    pub mcp_servers: Vec<McpServerConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct WebSearchTool {
    pub enabled: bool,
    pub provider: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReadUrlTool {
    pub enabled: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct McpServerConfig {
    pub name: String,
    pub enabled: bool,
    pub url: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessDefaults {
    pub language: String,
    pub output_format: String,
}

#[derive(Clone, Debug)]
pub struct ProfilesConfig {
    pub backends: BTreeMap<String, BackendConfig>,
    pub profiles: BTreeMap<String, HarnessProfile>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileKind {
    GenerateArticle,
    AnswerQuestion,
    RewriteArticle,
    PublishBaiduKu,
}

impl ProfileKind {
    pub fn default_profile_id(self) -> &'static str {
        match self {
            Self::AnswerQuestion => "repo-qa-default",
            Self::PublishBaiduKu => "ku-publish-default",
            Self::GenerateArticle | Self::RewriteArticle => "deep-research-default",
        }
    }
    pub fn for_job_type(job_type: &str) -> Self {
        match job_type {
            "answer_question" => Self::AnswerQuestion,
            "rewrite_article" => Self::RewriteArticle,
            "publish_baidu_ku" => Self::PublishBaiduKu,
            _ => Self::GenerateArticle,
        }
    }
}

#[derive(Debug, Deserialize)]
struct ProfilesFileWire {
    #[serde(default)]
    backends: BTreeMap<String, BackendWire>,
    profiles: BTreeMap<String, ProfileWire>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
enum BackendWire {
    #[serde(rename = "dsh")]
    Dsh {
        #[serde(default = "default_dsh_binary")]
        binary: String,
        #[serde(default = "default_dsh_profile")]
        dsh_profile: String,
        #[serde(default = "default_approval")]
        approval_policy: ApprovalPolicy,
        permission_mode: Option<String>,
        #[serde(default)]
        article_workspace_write: bool,
        provider: String,
        #[serde(default = "default_dsh_api")]
        api: DshApi,
        base_url: String,
        api_key_env: String,
        #[serde(default = "default_true")]
        use_dsh_credentials: bool,
        reasoning: Option<Reasoning>,
        patch_path: Option<String>,
    },
    #[serde(rename = "deepseek-api")]
    DeepseekApi {
        base_url: String,
        api_key_env: String,
    },
    #[serde(rename = "openai-compatible")]
    OpenAiCompatible {
        base_url: String,
        api_key_env: String,
    },
}
fn default_dsh_binary() -> String {
    "dsh".into()
}
fn default_dsh_profile() -> String {
    "headless".into()
}
fn default_approval() -> ApprovalPolicy {
    ApprovalPolicy::Never
}
fn default_dsh_api() -> DshApi {
    DshApi::AnthropicMessages
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
struct ProfileWire {
    adapter: String,
    backend: Option<String>,
    model: String,
    #[serde(default = "default_timeout")]
    timeout_sec: u64,
    idle_timeout_sec: Option<u64>,
    #[serde(default)]
    thinking: bool,
    #[serde(default = "default_budget")]
    context_budget_chars: usize,
    tools: ToolsWire,
    #[serde(default)]
    defaults: DefaultsWire,
}
fn default_timeout() -> u64 {
    300
}
fn default_budget() -> usize {
    48_000
}

#[derive(Debug, Deserialize)]
struct ToolsWire {
    #[serde(default)]
    web_search: WebSearchWire,
    #[serde(default)]
    read_url: ReadUrlWire,
    #[serde(default)]
    mcp_servers: Vec<McpServerWire>,
}
#[derive(Debug, Deserialize)]
struct WebSearchWire {
    #[serde(default)]
    enabled: bool,
    #[serde(default = "default_search_provider")]
    provider: String,
}
impl Default for WebSearchWire {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: default_search_provider(),
        }
    }
}
fn default_search_provider() -> String {
    "deepseek".into()
}
#[derive(Debug, Default, Deserialize)]
struct ReadUrlWire {
    #[serde(default)]
    enabled: bool,
}
#[derive(Debug, Deserialize)]
struct McpServerWire {
    name: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default = "default_mcp_url")]
    url: String,
}
fn default_mcp_url() -> String {
    "https://mcp.deepwiki.com/mcp".into()
}
#[derive(Debug, Deserialize)]
struct DefaultsWire {
    #[serde(default = "default_language")]
    language: String,
    #[serde(default = "default_output_format")]
    output_format: String,
}
impl Default for DefaultsWire {
    fn default() -> Self {
        Self {
            language: default_language(),
            output_format: default_output_format(),
        }
    }
}
fn default_language() -> String {
    "zh".into()
}
fn default_output_format() -> String {
    "knowledge-sea-v1".into()
}

fn valid_url(value: &str) -> bool {
    Url::parse(value).is_ok()
}

fn convert_backend(id: &str, wire: BackendWire) -> Result<BackendConfig> {
    match wire {
        BackendWire::Dsh {
            binary,
            dsh_profile,
            approval_policy,
            permission_mode,
            article_workspace_write,
            provider,
            api,
            base_url,
            api_key_env,
            use_dsh_credentials,
            reasoning,
            patch_path,
        } => {
            if provider.trim().is_empty() || api_key_env.trim().is_empty() || !valid_url(&base_url)
            {
                bail!("backend「{id}」配置无效");
            }
            Ok(BackendConfig::Dsh {
                id: id.to_string(),
                binary,
                dsh_profile,
                approval_policy,
                permission_mode,
                article_workspace_write,
                provider,
                api,
                base_url,
                api_key_env,
                use_dsh_credentials,
                reasoning,
                patch_path,
            })
        }
        BackendWire::DeepseekApi {
            base_url,
            api_key_env,
        } => {
            if api_key_env.trim().is_empty() || !valid_url(&base_url) {
                bail!("backend「{id}」配置无效");
            }
            Ok(BackendConfig::DeepseekApi {
                id: id.to_string(),
                base_url,
                api_key_env,
            })
        }
        BackendWire::OpenAiCompatible {
            base_url,
            api_key_env,
        } => {
            if api_key_env.trim().is_empty() || !valid_url(&base_url) {
                bail!("backend「{id}」配置无效");
            }
            Ok(BackendConfig::OpenAiCompatible {
                id: id.to_string(),
                base_url,
                api_key_env,
            })
        }
    }
}

fn read_config(
    root: &Path,
) -> Result<(
    BTreeMap<String, BackendConfig>,
    BTreeMap<String, ProfileWire>,
)> {
    let file = root.join("config/profiles.yml");
    if !file.exists() {
        bail!("缺少 Harness Profile 配置：{}", file.display());
    }
    let text =
        fs::read_to_string(&file).with_context(|| format!("读取 {} 失败", file.display()))?;
    let wire: ProfilesFileWire =
        serde_yaml::from_str(&text).map_err(|e| anyhow!("config/profiles.yml 配置无效：{e}"))?;
    let mut backends = BTreeMap::new();
    for (id, backend) in wire.backends {
        backends.insert(id.clone(), convert_backend(&id, backend)?);
    }
    if wire.profiles.is_empty() {
        bail!("config/profiles.yml 配置无效：profiles 不能为空");
    }
    Ok((backends, wire.profiles))
}

pub fn load_profiles(root: &Path) -> Result<ProfilesConfig> {
    let (backends, raw_profiles) = read_config(root)?;
    let env_backend = std::env::var("KNOWLEDGE_SEA_BACKEND")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let env_model = std::env::var("KNOWLEDGE_SEA_MODEL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let default_backend = BackendConfig::DeepseekApi {
        id: "deepseek-official".into(),
        base_url: "https://api.deepseek.com".into(),
        api_key_env: "DEEPSEEK_API_KEY".into(),
    };
    let mut profiles = BTreeMap::new();
    for (id, p) in raw_profiles {
        if p.adapter.trim().is_empty()
            || p.model.trim().is_empty()
            || !matches!(p.defaults.language.as_str(), "zh" | "en")
            || p.tools
                .mcp_servers
                .iter()
                .any(|s| s.name.trim().is_empty() || !valid_url(&s.url))
        {
            bail!("profile「{id}」配置无效");
        }
        if p.timeout_sec == 0
            || p.timeout_sec > 10800
            || p.idle_timeout_sec.is_some_and(|s| !(1..=10800).contains(&s))
            || p.context_budget_chars == 0
            || p.context_budget_chars > 500_000
        {
            bail!("profile「{id}」配置无效");
        }
        let backend_id = env_backend.clone().or(p.backend);
        let backend = match backend_id {
            Some(ref backend_id) => backends
                .get(backend_id)
                .cloned()
                .ok_or_else(|| anyhow!("Profile「{id}」引用了未知后端「{backend_id}」"))?,
            None => default_backend.clone(),
        };
        profiles.insert(
            id.clone(),
            HarnessProfile {
                id,
                adapter: p.adapter,
                backend,
                model: env_model.clone().unwrap_or(p.model),
                timeout_sec: p.timeout_sec,
                idle_timeout_sec: p.idle_timeout_sec,
                thinking: p.thinking,
                context_budget_chars: p.context_budget_chars,
                tools: HarnessTools {
                    web_search: WebSearchTool {
                        enabled: p.tools.web_search.enabled,
                        provider: p.tools.web_search.provider,
                    },
                    read_url: ReadUrlTool {
                        enabled: p.tools.read_url.enabled,
                    },
                    mcp_servers: p
                        .tools
                        .mcp_servers
                        .into_iter()
                        .map(|s| McpServerConfig {
                            name: s.name,
                            enabled: s.enabled,
                            url: s.url,
                        })
                        .collect(),
                },
                defaults: HarnessDefaults {
                    language: p.defaults.language,
                    output_format: p.defaults.output_format,
                },
            },
        );
    }
    Ok(ProfilesConfig { backends, profiles })
}

pub fn resolve_profile(
    root: &Path,
    profile_id: Option<&str>,
    kind: ProfileKind,
) -> Result<HarnessProfile> {
    let config = load_profiles(root)?;
    let id = profile_id
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| kind.default_profile_id());
    config
        .profiles
        .get(id)
        .cloned()
        .ok_or_else(|| anyhow!("未知 Harness Profile：{id}"))
}
