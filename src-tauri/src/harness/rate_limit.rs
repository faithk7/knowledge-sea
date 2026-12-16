use super::HarnessError;
use regex::Regex;

#[derive(Clone, Copy, Debug)]
pub struct RateLimit {
    pub retry_after_ms: Option<i64>,
    pub publish_started: bool,
}

pub fn retry_after_ms(value: &str) -> Option<i64> {
    let hint = value.trim();
    let ms = match hint.parse::<u64>() {
        Ok(seconds) => seconds.min(86400) as i64 * 1000,
        Err(_) => {
            chrono::DateTime::parse_from_rfc2822(hint)
                .ok()?
                .timestamp_millis()
                - chrono::Utc::now().timestamp_millis()
        }
    };
    (ms > 0).then_some(ms.min(86_400_000))
}

pub fn provider_failure(
    diagnostic: &str,
    status: Option<u16>,
    header: Option<&str>,
) -> Option<HarnessError> {
    if Regex::new(r"(?i)insufficient[_ -](user[_ -])?(quota|balance)|quota[_-](exceeded|exhausted)|billing_hard_limit_reached|exceeded your current quota|余额不足|额度已耗尽|用户额度不足")
        .unwrap().is_match(diagnostic)
    {
        return Some(HarnessError::permanent("模型服务额度已用尽，请检查账户余额或配额"));
    }
    let limited = match status {
        Some(code) => code == 429,
        None => Regex::new(
            r"(?i)\b429\b|rate[_ -]?limit|too many requests|请求过于频繁|请求频率超限|触发限流",
        )
        .unwrap()
        .is_match(diagnostic),
    };
    if !limited {
        return None;
    }
    let delay = header.and_then(retry_after_ms).or_else(|| {
        let re = Regex::new(
            r#"(?i)retry[-_ ]?after(ms)?["']?\s*[:=]\s*["']?(\d+\b|[a-z]{3}, [^\r\n"]{1,40} GMT)"#,
        )
        .unwrap();
        let hint = re.captures(diagnostic)?;
        if hint.get(1).is_some() {
            hint[2]
                .parse::<i64>()
                .ok()
                .filter(|ms| *ms > 0)
                .map(|ms| ms.min(86_400_000))
        } else {
            retry_after_ms(&hint[2])
        }
    });
    let mut error = HarnessError::retryable("模型服务限流（429）");
    error.rate_limit = Some(RateLimit {
        retry_after_ms: delay,
        publish_started: false,
    });
    Some(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limit_hints_and_quota_errors() {
        let date = (chrono::Utc::now() + chrono::Duration::seconds(90))
            .format("%a, %d %b %Y %H:%M:%S GMT")
            .to_string();
        assert!((88000..=90000).contains(&retry_after_ms(&date).unwrap()));
        assert_eq!(retry_after_ms("invalid"), None);
        let err =
            provider_failure(r#"{"code":"RATE_LIMIT","retryAfterMs":45000}"#, None, None).unwrap();
        assert_eq!(err.rate_limit.unwrap().retry_after_ms, Some(45000));
        assert!(provider_failure("request id 429035", None, None).is_none());
        let err = provider_failure("insufficient_quota", Some(429), Some("60")).unwrap();
        assert!(!err.retryable && err.rate_limit.is_none());
    }
}
