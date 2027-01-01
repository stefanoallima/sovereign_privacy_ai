//! Deterministic detection of structured personal data.
//!
//! The GLiNER model is good at names and addresses but regularly misses
//! identifiers with a fixed shape (in practice it overlooked a plain email
//! address). Those are found here instead, with checksums where the format has
//! one so ordinary numbers are left alone. Needs no downloaded model.

use crate::gliner::DetectedEntity;
use regex::Regex;
use std::sync::OnceLock;

type Validator = fn(&str) -> bool;

fn always(_: &str) -> bool {
    true
}

fn digits(s: &str) -> Vec<u32> {
    s.chars().filter_map(|c| c.to_digit(10)).collect()
}

/// ISO 13616 mod-97 check.
fn valid_iban(s: &str) -> bool {
    let compact: Vec<char> = s.chars().filter(|c| !c.is_whitespace()).collect();
    if !(15..=34).contains(&compact.len()) {
        return false;
    }
    let mut rem: u32 = 0;
    for c in compact[4..].iter().chain(compact[..4].iter()) {
        let Some(v) = c.to_digit(36) else { return false };
        rem = if v > 9 { (rem * 100 + v) % 97 } else { (rem * 10 + v) % 97 };
    }
    rem == 1
}

/// Luhn check for payment cards.
fn valid_card(s: &str) -> bool {
    let d = digits(s);
    if !(13..=19).contains(&d.len()) {
        return false;
    }
    let sum: u32 = d
        .iter()
        .rev()
        .enumerate()
        .map(|(i, &n)| match (i % 2, n * 2) {
            (0, _) => n,
            (_, x) if x > 9 => x - 9,
            (_, x) => x,
        })
        .sum();
    sum % 10 == 0
}

/// Dutch BSN "11-test".
fn valid_bsn(s: &str) -> bool {
    let d = digits(s);
    if d.len() != 9 || d.iter().all(|&n| n == 0) {
        return false;
    }
    let sum: i32 = (0..8).map(|i| (9 - i as i32) * d[i] as i32).sum::<i32>() - d[8] as i32;
    sum % 11 == 0
}

fn valid_phone(s: &str) -> bool {
    (8..=15).contains(&digits(s).len())
}

fn patterns() -> &'static [(&'static str, Regex, Validator)] {
    static PATTERNS: OnceLock<Vec<(&'static str, Regex, Validator)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let p = |label, re: &str, check: Validator| {
            (label, Regex::new(re).expect("static pattern"), check)
        };
        vec![
            p(
                "email address",
                r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+",
                always,
            ),
            p(
                "bank account",
                r"\b[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]{4}){2,7}(?: ?[A-Za-z0-9]{1,3})?\b",
                valid_iban,
            ),
            p("credit card number", r"\b\d(?:[ \-]?\d){12,18}\b", valid_card),
            // International form, or Dutch national mobile form.
            p(
                "phone number",
                r"(?:\+|\b00)[1-9]\d{0,2}(?:[ .\-]?\(?\d{1,4}\)?){2,6}\b|\b06[ \-]?(?:\d[ \-]?){7}\d\b",
                valid_phone,
            ),
            // Italian codice fiscale.
            p(
                "tax identification number",
                r"(?i)\b[A-Z]{6}\d{2}[ABCDEHLMPRST]\d{2}[A-Z]\d{3}[A-Z]\b",
                always,
            ),
            p(
                "social security number",
                r"\b\d{3}[ .\-]?\d{3}[ .\-]?\d{3}\b",
                valid_bsn,
            ),
        ]
    })
}

pub fn detect_structured_pii(text: &str) -> Vec<DetectedEntity> {
    let mut out: Vec<DetectedEntity> = Vec::new();
    for (label, re, check) in patterns() {
        for m in re.find_iter(text) {
            // An IBAN or card must not also be reported as a shorter number.
            if out.iter().any(|e| m.start() < e.end && e.start < m.end()) || !check(m.as_str()) {
                continue;
            }
            out.push(DetectedEntity {
                text: m.as_str().to_string(),
                label: (*label).to_string(),
                confidence: 1.0,
                start: m.start(),
                end: m.end(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(text: &str) -> Vec<(String, String)> {
        detect_structured_pii(text)
            .into_iter()
            .map(|e| {
                assert_eq!(&text[e.start..e.end], e.text);
                (e.label, e.text)
            })
            .collect()
    }

    #[test]
    fn finds_each_structured_identifier() {
        for (text, label, value) in [
            ("mail è giulia.bianchi@example.co.uk.", "email address", "giulia.bianchi@example.co.uk"),
            ("IBAN NL91 ABNA 0417 1643 00 ok", "bank account", "NL91 ABNA 0417 1643 00"),
            ("IBAN IT60X0542811101000000123456 ok", "bank account", "IT60X0542811101000000123456"),
            ("card 4111 1111 1111 1111 ok", "credit card number", "4111 1111 1111 1111"),
            ("call +39 347 123 4567 now", "phone number", "+39 347 123 4567"),
            ("call 06-12345678 now", "phone number", "06-12345678"),
            ("CF RSSMRA85T10A562S ok", "tax identification number", "RSSMRA85T10A562S"),
            ("BSN 111222333 ok", "social security number", "111222333"),
        ] {
            assert_eq!(found(text), vec![(label.to_string(), value.to_string())], "{text}");
        }
    }

    #[test]
    fn leaves_ordinary_numbers_alone() {
        for text in [
            "Art. 1456 c.c. and D.Lgs. 81/2008",
            "revenue was 123456789 in 2026",
            "order 4111 1111 1111 1112",
            "NL00 ABNA 0417 1643 00",
            "between 10 000 and 25 000 EUR",
            "version 1.20.1 build 20270101",
        ] {
            assert_eq!(found(text), vec![], "{text}");
        }
    }
}
