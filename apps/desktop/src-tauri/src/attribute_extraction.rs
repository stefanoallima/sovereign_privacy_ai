/**
 * Attribute Extraction Module
 *
 * Privacy-first approach: Instead of sending anonymized text to cloud,
 * extract only non-identifying attributes (income bracket, employment type, etc.)
 *
 * This reduces:
 * 1. Token count (cost savings)
 * 2. Context leakage (rare job + city = identifiable)
 * 3. Attack surface for PII extraction
 */

use crate::inference::LocalInference;
use serde::{Deserialize, Serialize};
use log::info;
use std::error::Error;

/// Privacy-safe attributes extracted from user context
/// These are categorical/bucketed values that cannot identify an individual
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TaxAttributes {
    // Income & Employment
    pub income_bracket: Option<IncomeBracket>,
    pub employment_type: Option<EmploymentType>,
    pub has_multiple_employers: Option<bool>,
    pub receives_benefits: Option<bool>,

    // Housing & Assets
    pub housing_situation: Option<HousingSituation>,
    pub has_mortgage: Option<bool>,
    pub has_savings_above_threshold: Option<bool>,  // >€57k (Box 3 threshold)
    pub has_investments: Option<bool>,

    // Family & Filing
    pub filing_status: Option<FilingStatus>,
    pub has_dependents: Option<bool>,
    pub has_fiscal_partner: Option<bool>,

    // Special Situations
    pub has_30_percent_ruling: Option<bool>,
    pub is_entrepreneur: Option<bool>,
    pub has_foreign_income: Option<bool>,
    pub has_crypto_assets: Option<bool>,

    // Tax-specific
    pub relevant_boxes: Vec<String>,  // ["Box 1", "Box 3"]
    pub deduction_categories: Vec<String>,  // ["mortgage_interest", "healthcare"]
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum IncomeBracket {
    Below20k,
    Range20kTo40k,
    Range40kTo70k,
    Range70kTo100k,
    Above100k,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum EmploymentType {
    Employee,
    Freelancer,
    Entrepreneur,  // ZZP/Eenmanszaak
    Director,      // DGA
    Retired,
    Student,
    Unemployed,
    Mixed,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum HousingSituation {
    Owner,
    Renter,
    LivingWithParents,
    SocialHousing,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum FilingStatus {
    Single,
    Married,
    RegisteredPartner,
    Cohabiting,
    Divorced,
    Widowed,
    Unknown,
}

/// What the local model must answer. It copies the income and [`income_bracket`] picks the
/// bracket, because small models pick the wrong one. Other values are the names the enums above accept. The
/// lists are closed too, so no personal detail can slip into them and reach the cloud.
const TAX_ATTRIBUTES_SCHEMA: &str = r#"{
  "type": "object",
  "properties": {
    "yearly_income_euros": {"type": ["integer", "null"]},
    "employment_type": {"enum": ["Employee", "Freelancer", "Entrepreneur", "Director", "Retired", "Student", "Unemployed", "Mixed", null]},
    "has_multiple_employers": {"type": ["boolean", "null"]},
    "receives_benefits": {"type": ["boolean", "null"]},
    "housing_situation": {"enum": ["Owner", "Renter", "LivingWithParents", "SocialHousing", null]},
    "has_mortgage": {"type": ["boolean", "null"]},
    "has_savings_above_threshold": {"type": ["boolean", "null"]},
    "has_investments": {"type": ["boolean", "null"]},
    "filing_status": {"enum": ["Single", "Married", "RegisteredPartner", "Cohabiting", "Divorced", "Widowed", null]},
    "has_dependents": {"type": ["boolean", "null"]},
    "has_fiscal_partner": {"type": ["boolean", "null"]},
    "has_30_percent_ruling": {"type": ["boolean", "null"]},
    "is_entrepreneur": {"type": ["boolean", "null"]},
    "has_foreign_income": {"type": ["boolean", "null"]},
    "has_crypto_assets": {"type": ["boolean", "null"]},
    "relevant_boxes": {"type": "array", "maxItems": 3, "items": {"enum": ["Box 1", "Box 2", "Box 3"]}},
    "deduction_categories": {"type": "array", "maxItems": 5, "items": {"enum": ["mortgage_interest", "healthcare", "study_costs", "donations", "alimony"]}}
  },
  "required": ["yearly_income_euros", "employment_type", "has_multiple_employers", "receives_benefits", "housing_situation", "has_mortgage", "has_savings_above_threshold", "has_investments", "filing_status", "has_dependents", "has_fiscal_partner", "has_30_percent_ruling", "is_entrepreneur", "has_foreign_income", "has_crypto_assets", "relevant_boxes", "deduction_categories"],
  "additionalProperties": false
}"#;

/// Bracket for a yearly income, if the text really mentions that amount. Less than 10,000
/// is most likely a monthly amount, so it does not count.
fn income_bracket(amount: u64, text: &str) -> Option<IncomeBracket> {
    if amount < 10_000 || !mentions_amount(text, amount) {
        return None;
    }
    Some(match amount {
        ..20_000 => IncomeBracket::Below20k,
        ..40_000 => IncomeBracket::Range20kTo40k,
        ..70_000 => IncomeBracket::Range40kTo70k,
        ..100_000 => IncomeBracket::Range70kTo100k,
        _ => IncomeBracket::Above100k,
    })
}

/// Finds 52000 written as "52000", "52.000", "52,000.00", "52k" or "52mila".
fn mentions_amount(text: &str, amount: u64) -> bool {
    let amount = amount.to_string();
    let text = text.to_lowercase();
    let mut rest = text.as_str();
    while let Some(start) = rest.find(|c: char| c.is_ascii_digit()) {
        rest = &rest[start..];
        let end = rest
            .find(|c: char| !c.is_ascii_digit() && !matches!(c, '.' | ',' | '\''))
            .unwrap_or(rest.len());
        let digits: String = rest[..end].chars().filter(char::is_ascii_digit).collect();
        rest = &rest[end..];
        let unit = rest.trim_start();
        let thousands = unit.starts_with("mila")
            || unit.strip_prefix('k').is_some_and(|u| !u.starts_with(char::is_alphabetic));
        let cents = digits.strip_prefix(&amount).is_some_and(|c| c.is_empty() || c == "00");
        if cents || (thousands && format!("{digits}000") == amount) {
            return true;
        }
    }
    false
}

/// Reads the model's answer to [`TAX_ATTRIBUTES_SCHEMA`].
fn read_attributes(answer: &str, text: &str) -> Result<TaxAttributes, serde_json::Error> {
    #[derive(Deserialize)]
    struct Answer {
        yearly_income_euros: Option<u64>,
        #[serde(flatten)]
        attributes: TaxAttributes,
    }
    let Answer { yearly_income_euros, mut attributes } = serde_json::from_str(answer)?;
    attributes.income_bracket = yearly_income_euros.and_then(|a| income_bracket(a, text));
    Ok(attributes)
}

/// Attribute extractor using local Ollama
pub struct AttributeExtractor {
    confidence_threshold: f32,
}

impl AttributeExtractor {
    pub fn new() -> Self {
        AttributeExtractor {
            confidence_threshold: 0.7,
        }
    }

    pub fn with_threshold(threshold: f32) -> Self {
        AttributeExtractor {
            confidence_threshold: threshold,
        }
    }

    /// Extract privacy-safe attributes from text using local LLM
    pub async fn extract_attributes(
        &self,
        text: &str,
        inference: &dyn LocalInference,
    ) -> Result<TaxAttributes, Box<dyn Error + Send + Sync>> {
        info!("Extracting tax attributes from text (length: {} chars)", text.len());

        let prompt = self.build_extraction_prompt(text);

        // Use local inference to extract attributes
        let response = inference.generate_json_schema(&prompt, TAX_ATTRIBUTES_SCHEMA, 512).await.map_err(|e| -> Box<dyn Error + Send + Sync> { Box::new(e) })?;

        // Parse the JSON response into TaxAttributes
        let attributes: TaxAttributes = read_attributes(&response, text)
            .unwrap_or_else(|e| {
                info!("Failed to parse attributes JSON: {}, using defaults", e);
                TaxAttributes::default()
            });

        info!("Extracted attributes: {:?}", attributes);
        Ok(attributes)
    }

    /// Build prompt for attribute extraction (local LLM)
    fn build_extraction_prompt(&self, text: &str) -> String {
        format!(r#"Analyze the following text about a Dutch taxpayer and extract ONLY categorical attributes.
DO NOT extract any names, addresses or identifying information.

Text to analyze:
---
{}
---

Output a JSON object with these fields (use null for everything the text does not say):
{{
  "yearly_income_euros": the income per year as a number | null,
  "employment_type": "Employee" | "Freelancer" | "Entrepreneur" | "Director" | "Retired" | "Student" | "Unemployed" | "Mixed" | null,
  "has_multiple_employers": true | false | null,
  "receives_benefits": true | false | null,
  "housing_situation": "Owner" | "Renter" | "LivingWithParents" | "SocialHousing" | null,
  "has_mortgage": true | false | null,
  "has_savings_above_threshold": true | false | null,
  "has_investments": true | false | null,
  "filing_status": "Single" | "Married" | "RegisteredPartner" | "Cohabiting" | "Divorced" | "Widowed" | null,
  "has_dependents": true | false | null,
  "has_fiscal_partner": true | false | null,
  "has_30_percent_ruling": true | false | null,
  "is_entrepreneur": true | false | null,
  "has_foreign_income": true | false | null,
  "has_crypto_assets": true | false | null,
  "relevant_boxes": any of "Box 1", "Box 2", "Box 3",
  "deduction_categories": any of "mortgage_interest", "healthcare", "study_costs", "donations", "alimony"
}}

Output ONLY valid JSON, no explanation:"#, text)
    }

    /// Convert attributes to a privacy-safe prompt for cloud LLM
    pub fn attributes_to_prompt(&self, attributes: &TaxAttributes, question: &str) -> String {
        let mut context_parts = Vec::new();

        // Income & Employment
        if let Some(ref bracket) = attributes.income_bracket {
            context_parts.push(format!("income bracket: {:?}", bracket));
        }
        if let Some(ref emp_type) = attributes.employment_type {
            context_parts.push(format!("employment: {:?}", emp_type));
        }
        if attributes.has_multiple_employers == Some(true) {
            context_parts.push("has multiple employers".to_string());
        }
        if attributes.receives_benefits == Some(true) {
            context_parts.push("receives government benefits".to_string());
        }

        // Housing
        if let Some(ref housing) = attributes.housing_situation {
            context_parts.push(format!("housing: {:?}", housing));
        }
        if attributes.has_mortgage == Some(true) {
            context_parts.push("has mortgage".to_string());
        }
        if attributes.has_savings_above_threshold == Some(true) {
            context_parts.push("savings above Box 3 threshold".to_string());
        }
        if attributes.has_investments == Some(true) {
            context_parts.push("has investments".to_string());
        }

        // Family
        if let Some(ref status) = attributes.filing_status {
            context_parts.push(format!("filing status: {:?}", status));
        }
        if attributes.has_dependents == Some(true) {
            context_parts.push("has dependents".to_string());
        }
        if attributes.has_fiscal_partner == Some(true) {
            context_parts.push("has fiscal partner".to_string());
        }

        // Special
        if attributes.has_30_percent_ruling == Some(true) {
            context_parts.push("has 30% ruling".to_string());
        }
        if attributes.is_entrepreneur == Some(true) {
            context_parts.push("is entrepreneur/ZZP".to_string());
        }
        if attributes.has_foreign_income == Some(true) {
            context_parts.push("has foreign income".to_string());
        }
        if attributes.has_crypto_assets == Some(true) {
            context_parts.push("has cryptocurrency assets".to_string());
        }

        // Boxes
        if !attributes.relevant_boxes.is_empty() {
            context_parts.push(format!("relevant tax boxes: {}", attributes.relevant_boxes.join(", ")));
        }

        // Deductions
        if !attributes.deduction_categories.is_empty() {
            context_parts.push(format!("potential deductions: {}", attributes.deduction_categories.join(", ")));
        }

        let context = if context_parts.is_empty() {
            "a Dutch taxpayer".to_string()
        } else {
            format!("a Dutch taxpayer with the following profile:\n- {}", context_parts.join("\n- "))
        };

        format!(
            "Context: {}\n\nQuestion: {}\n\nProvide advice based on Dutch tax law (Belastingdienst rules). Be specific about which tax boxes apply and any relevant deductions or exemptions.",
            context,
            question
        )
    }
}

/// Extract just the question/intent from user input (strip context)
pub fn extract_question_only(text: &str) -> String {
    // Look for question patterns
    let question_indicators = ["?", "how", "what", "when", "where", "why", "can i", "should i", "do i", "is it"];

    let sentences: Vec<&str> = text.split(|c| c == '.' || c == '?' || c == '!').collect();

    // Find sentences that look like questions
    let questions: Vec<&str> = sentences
        .iter()
        .filter(|s| {
            let lower = s.to_lowercase();
            question_indicators.iter().any(|ind| lower.contains(ind))
        })
        .copied()
        .collect();

    if questions.is_empty() {
        // No clear question found, return last sentence as likely intent
        sentences.last().unwrap_or(&text).trim().to_string()
    } else {
        questions.join(". ").trim().to_string()
    }
}

/// Confidence levels for attribute extraction
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttributeConfidence {
    pub overall: f32,
    pub income: f32,
    pub employment: f32,
    pub housing: f32,
    pub family: f32,
}

impl Default for AttributeConfidence {
    fn default() -> Self {
        AttributeConfidence {
            overall: 0.0,
            income: 0.0,
            employment: 0.0,
            housing: 0.0,
            family: 0.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The app drops every attribute if it cannot read one of them.
    #[test]
    fn every_answer_the_schema_allows_can_be_read() {
        let schema: serde_json::Value = serde_json::from_str(TAX_ATTRIBUTES_SCHEMA).unwrap();
        llama_cpp_2::json_schema_to_grammar(TAX_ATTRIBUTES_SCHEMA).unwrap();
        let properties = schema["properties"].as_object().unwrap();
        let empty = |p: &serde_json::Value| match p["type"] == "array" {
            true => serde_json::json!([]),
            false => serde_json::Value::Null,
        };
        let base: serde_json::Map<_, _> =
            properties.iter().map(|(k, p)| (k.clone(), empty(p))).collect();

        for (key, property) in properties {
            let values = match (&property["enum"], &property["items"]["enum"]) {
                (serde_json::Value::Array(v), _) => v.clone(),
                (_, serde_json::Value::Array(v)) => vec![serde_json::json!(v)],
                _ => vec![serde_json::json!(true), serde_json::Value::Null],
            };
            if key == "yearly_income_euros" {
                continue;
            }
            for value in values {
                let mut answer = base.clone();
                answer.insert(key.clone(), value.clone());
                let read: TaxAttributes = serde_json::from_value(answer.into())
                    .unwrap_or_else(|e| panic!("{key} = {value}: {e}"));
                assert_eq!(serde_json::to_value(read).unwrap()[key], value, "{key}");
            }
        }
    }

    #[test]
    fn income_bracket_needs_the_amount_in_the_text() {
        use IncomeBracket::*;
        for (amount, text, want) in [
            (52000, "I earn about 52000 euros", Some(Range40kTo70k)),
            (52000, "guadagno 52.000 euro", Some(Range40kTo70k)),
            (52000, "I earn 52,000.00.", Some(Range40kTo70k)),
            (31000, "about 31k a year", Some(Range20kTo40k)),
            (31000, "circa 31mila euro", Some(Range20kTo40k)),
            (120000, "120 k", Some(Above100k)),
            (52000, "my house cost 520000", None),
            (31000, "31 km away", None),
            (3000, "3000 a month", None),
            (40000, "I have a job", None),
        ] {
            assert_eq!(
                income_bracket(amount, text).map(|b| format!("{b:?}")),
                want.map(|b| format!("{b:?}")),
                "{amount} in {text}"
            );
        }
        let answer = r#"{"yearly_income_euros": 52000, "filing_status": "Married", "relevant_boxes": [], "deduction_categories": []}"#;
        let read = read_attributes(answer, "I earn 52k").unwrap();
        assert!(matches!(read.income_bracket, Some(Range40kTo70k)));
        assert!(read.filing_status.is_some());
    }

    #[test]
    fn test_extract_question_only() {
        let input = "I am Jan from Amsterdam. I earn 50000 euros per year. Can I deduct my mortgage interest?";
        let question = extract_question_only(input);
        assert!(question.contains("mortgage interest"));
    }

    #[test]
    fn test_attributes_to_prompt() {
        let extractor = AttributeExtractor::new();
        let mut attrs = TaxAttributes::default();
        attrs.income_bracket = Some(IncomeBracket::Range40kTo70k);
        attrs.employment_type = Some(EmploymentType::Employee);
        attrs.has_mortgage = Some(true);

        let prompt = extractor.attributes_to_prompt(&attrs, "Can I deduct mortgage interest?");

        assert!(prompt.contains("40kTo70k") || prompt.contains("40k"));
        assert!(prompt.contains("Employee") || prompt.contains("employee"));
        assert!(prompt.contains("mortgage"));
        assert!(!prompt.contains("Jan")); // No names
        assert!(!prompt.contains("50000")); // No specific amounts
    }

    #[test]
    fn test_default_attributes() {
        let attrs = TaxAttributes::default();
        assert!(attrs.income_bracket.is_none());
        assert!(attrs.relevant_boxes.is_empty());
    }
}
