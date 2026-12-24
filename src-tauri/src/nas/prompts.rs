use super::*;
use tauri::ipc::Channel;

pub async fn ask(state: &NasState, updates: &Channel<Value>, details: Value) -> Result<Value> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let id = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
    let (send, receive) = tokio::sync::oneshot::channel();
    *state.prompt.lock().await = Some((id.clone(), send));
    let result = async {
        updates
            .send(json!({"prompt": {"id": id, "details": details}}))
            .map_err(|_| "확인창과 연결이 끊어졌습니다.".to_owned())?;
        tokio::time::timeout(Duration::from_secs(1800), receive)
            .await
            .map_err(|_| "파일 처리 선택 시간이 지났습니다.".to_owned())?
            .map_err(|_| "파일 처리 선택이 취소됐습니다.".to_owned())
    }
    .await;
    *state.prompt.lock().await = None;
    result
}

#[tauri::command]
pub async fn nas_prompt_answer(
    state: State<'_, NasState>,
    id: String,
    answer: Value,
) -> Result<()> {
    let answer = if let Some(value) = answer.as_str() { json!({"value":value}) } else { answer };
    let mut pending = state.prompt.lock().await;
    if pending.as_ref().is_none_or(|(expected, _)| expected != &id) {
        return Err("이미 닫힌 확인창입니다.".into());
    }
    if answer != false
        && answer != true
        && answer["accepted"] != true
        && !matches!(
            answer["value"].as_str(),
            Some("keep" | "replace" | "skip" | "keepBoth" | "overwrite")
        )
    {
        return Err("파일 처리 방법을 확인하세요.".into());
    }
    let (_, send) = pending.take().unwrap();
    send.send(answer)
        .map_err(|_| "파일 처리가 종료됐습니다.".into())
}
