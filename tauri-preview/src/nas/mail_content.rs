//! Mail bodies are rendered as a small passive DOM tree, never executable HTML.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::HashMap;

pub(super) fn web_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.len() > 16384 || raw.chars().any(char::is_control) { return None; }
    let url = Url::parse(raw).ok()?;
    (["http", "https"].contains(&url.scheme()) && url.host_str().is_some()
        && url.username().is_empty() && url.password().is_none()).then(|| url.to_string())
}

// This is a recognition list for the warning UI, not a guarantee that content
// hosted by a service is safe. User-hosted domains (github.io, etc.) stay unknown.
pub(super) fn review_link(raw: &str) -> Result<Value> {
    let url = web_url(raw).ok_or("HTTP 또는 HTTPS 메일 링크를 확인하세요.")?;
    let parsed = Url::parse(&url).map_err(|_| "메일 링크를 확인하세요.")?;
    let host = parsed.host_str().unwrap_or_default();
    let known = parsed.scheme() == "https" && parsed.port().is_none() && [
        "google.com", "gmail.com", "youtube.com", "microsoft.com", "outlook.com",
        "office.com", "live.com", "apple.com", "icloud.com", "github.com",
        "naver.com", "daum.net", "kakao.com", "synology.com",
    ].iter().any(|domain| host == *domain || host.ends_with(&format!(".{domain}")));
    Ok(json!({"url":url,"host":host,"known":known}))
}

pub(super) fn raster_data(mime: &str, bytes: &[u8]) -> Option<String> {
    if bytes.len() > 2 * 1024 * 1024 { return None; }
    let valid = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    valid.then(|| format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

fn image_source(raw: &str, images: &HashMap<String, String>) -> Option<String> {
    if let Some(id) = raw.trim().strip_prefix("cid:") {
        return images.get(id.trim_matches(['<', '>'])).cloned();
    }
    if let Some(data) = raw.strip_prefix("data:") {
        let (mime, encoded) = data.split_once(";base64,")?;
        if encoded.len() > 3 * 1024 * 1024 { return None; }
        return raster_data(mime, &STANDARD.decode(encoded).ok()?);
    }
    web_url(raw)
}

pub(super) fn render(html: &str, images: &HashMap<String, String>) -> Vec<Value> {
    fn children(element: scraper::ElementRef<'_>, images: &HashMap<String, String>, depth: usize, remaining: &mut usize) -> Vec<Value> {
        if depth > 32 { return Vec::new(); }
        let mut result = Vec::new();
        for child in element.children() {
            if *remaining == 0 { break; }
            *remaining -= 1;
            match child.value() {
                scraper::Node::Text(text) => result.push(json!({"text":text.text.to_string()})),
                scraper::Node::Element(element) => {
                    let tag = element.name();
                    if ["script", "style", "iframe", "object", "embed", "svg", "math", "form", "input", "button", "meta", "link", "base", "head", "template"].contains(&tag) { continue; }
                    let Some(node) = scraper::ElementRef::wrap(child) else { continue; };
                    if tag == "img" {
                        if let Some(src) = element.attr("src").and_then(|src| image_source(src, images)) {
                            result.push(json!({"tag":"img", "src":src, "alt":element.attr("alt").unwrap_or("메일 이미지").chars().take(200).collect::<String>()}));
                        }
                        continue;
                    }
                    let nested = children(node, images, depth + 1, remaining);
                    let allowed = ["p", "div", "span", "strong", "b", "em", "i", "u", "s", "ul", "ol", "li", "br", "hr", "h1", "h2", "h3", "h4", "blockquote", "pre", "code", "table", "thead", "tbody", "tfoot", "tr", "th", "td"];
                    if tag == "a" {
                        if let Some(href) = element.attr("href").and_then(web_url) {
                            result.push(json!({"tag":"a", "href":href, "children":nested}));
                        } else { result.extend(nested); }
                    } else if allowed.contains(&tag) {
                        result.push(json!({"tag":tag, "children":nested}));
                    } else { result.extend(nested); }
                }
                _ => {}
            }
        }
        result
    }
    let document = scraper::Html::parse_fragment(html);
    children(document.root_element(), images, 0, &mut 4000)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unfamiliar_lookalike_insecure_and_user_hosted_addresses_need_confirmation() {
        assert_eq!(review_link("https://accounts.google.com/path").unwrap()["known"],true);
        for url in ["https://google.com.evil.test", "https://notgoogle.com", "https://github.io", "https://demo.github.io", "http://google.com", "https://google.com:4444", "https://xn--pple-43d.com", "https://example.test"] {
            assert_eq!(review_link(url).unwrap()["known"],false,"{url}");
        }
        for url in ["file:///tmp/example", "javascript:alert(1)", "https://google.com@evil.test"] { assert!(review_link(url).is_err()); }
    }

    #[test]
    fn keeps_links_images_and_text_but_drops_active_content_and_attributes() {
        let html = r#"<style>body{display:none}</style><p onclick='bad()'>Hello &amp; welcome <a href='https://example.test/activate?a=1&amp;b=2' style='position:fixed'>Activate</a><script>bad()</script><iframe src='https://bad.test'></iframe><a href='javascript:bad()'>unsafe</a><img src='https://example.test/logo.png' onerror='bad()'><img src='file:///tmp/a'><svg onload='bad()'></svg></p>"#;
        let value = serde_json::to_string(&render(html, &HashMap::new())).unwrap();
        assert!(value.contains("https://example.test/activate?a=1&b=2"));
        assert!(value.contains("Hello & welcome"));
        assert!(value.contains("logo.png"));
        for unsafe_value in ["onclick", "onerror", "bad()", "position:fixed", "iframe", "file:", "svg"] { assert!(!value.contains(unsafe_value), "{unsafe_value}"); }
    }
    #[test]
    fn embedded_raster_images_are_bounded_and_svg_is_rejected() {
        let mut images = HashMap::new();
        images.insert("logo".into(), raster_data("image/png", b"\x89PNG\r\n\x1a\nfixture").unwrap());
        let value = render("<img src='cid:logo' alt='Logo'>", &images);
        assert!(value[0]["src"].as_str().unwrap().starts_with("data:image/png;base64,"));
        assert!(raster_data("image/svg+xml", b"<svg/>").is_none());
        assert!(raster_data("image/png", b"not a png").is_none());
        assert!(raster_data("image/png", &vec![0; 2*1024*1024+1]).is_none());
        assert!(web_url("https://user:password@example.test").is_none());
        assert!(web_url("javascript:alert(1)").is_none());
    }
}
