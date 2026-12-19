use super::{domain_err, prepare_staging, sync_index_under_lock, JobContext};
use crate::domain::{NoteStatus, ReplyAuthor};
use crate::harness::{prompts, HarnessError, HarnessRequest};
use crate::qa::build_question_context;
use serde::Deserialize;
use serde_json::json;
use std::fs;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerQuestionPayload {
    pub note_id: String,
    #[serde(default)]
    pub mode: AnswerQuestionMode,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AnswerQuestionMode {
    #[default]
    Answer,
    CodeCommentary,
}

pub fn validate_payload(value: &serde_json::Value) -> Result<AnswerQuestionPayload, HarnessError> {
    let payload: AnswerQuestionPayload = serde_json::from_value(value.clone())
        .map_err(|e| HarnessError::permanent(format!("answer_question payload 无效：{e}")))?;
    if payload.note_id.trim().is_empty() {
        return Err(HarnessError::permanent("answer_question payload 无效"));
    }
    Ok(payload)
}

pub async fn execute(
    ctx: &JobContext,
    payload: &AnswerQuestionPayload,
) -> Result<serde_json::Value, HarnessError> {
    let note = ctx
        .state
        .get_note(&payload.note_id)
        .map_err(domain_err)?
        .ok_or_else(|| HarnessError::retryable(format!("笔记不存在：{}", payload.note_id)))?;
    let article = ctx
        .load_for_job()?
        .articles
        .into_iter()
        .find(|a| a.slug == note.slug)
        .ok_or_else(|| HarnessError::retryable(format!("文章不存在：{}", note.slug)))?;
    let replies = ctx
        .state
        .list_replies(std::slice::from_ref(&note.id))
        .map_err(domain_err)?;
    let context =
        build_question_context(&article, &note, &replies, ctx.profile.context_budget_chars);
    let staging = prepare_staging(&ctx.root, &ctx.job.id)?;
    let request = HarnessRequest {
        job_id: ctx.job.id.clone(),
        job_type: ctx.job.job_type.clone(),
        profile: ctx.profile.clone(),
        system_prompt: if payload.mode == AnswerQuestionMode::CodeCommentary {
            prompts::code_commentary_system_prompt().to_string()
        } else {
            prompts::answer_system_prompt().to_string()
        },
        user_prompt: context,
        article_title: None,
        repos: article
            .source
            .as_ref()
            .map(|s| s.repos.clone())
            .unwrap_or_default(),
        working_dir: Some(staging.clone()),
        draft_store: None,
        workspace_root: Some(ctx.root.clone()),
        cancellation: ctx.cancellation.clone(),
        on_log: ctx.on_log.clone(),
        on_activity: Some(ctx.on_activity.clone()),
    };
    let result = ctx.adapter.run(&request).await;
    let _ = fs::remove_dir_all(&staging);
    let result = result?;
    if ctx.cancellation.is_cancelled() {
        return Err(HarnessError::cancelled());
    }
    let sources = serde_json::to_value(&result.citations)?;
    let reply = ctx
        .state
        .create_reply(
            &note.id,
            ReplyAuthor::Assistant,
            result.output_text.trim(),
            Some(&sources),
            Some(&ctx.job.id),
        )
        .map_err(domain_err)?;
    ctx.state
        .update_note(&note.id, None, Some(NoteStatus::Answered))
        .map_err(domain_err)?;
    sync_index_under_lock(&ctx.root, &ctx.state)?;
    Ok(json!({"replyId": reply.id}))
}
