//! Vector similarity and embedding utilities
//!
//! Provides cosine similarity calculation and embedding management.
//! Falls back to time-based scoring when vector mode is disabled.

use std::collections::HashMap;

/// Calculate cosine similarity between two vectors
/// Returns value between -1.0 and 1.0
pub fn cosine_similarity(a: &[f64], b: &[f64]) -> f64 {
    if a.len() != b.len() {
        return 0.0;
    }

    let dot_product: f64 = a.iter().zip(b.iter()).map(|(x, y)| x * y).sum();
    let magnitude_a: f64 = a.iter().map(|x| x * x).sum::<f64>().sqrt();
    let magnitude_b: f64 = b.iter().map(|x| x * x).sum::<f64>().sqrt();

    if magnitude_a == 0.0 || magnitude_b == 0.0 {
        return 0.0;
    }

    dot_product / (magnitude_a * magnitude_b)
}

/// Calculate memory activation score based on similarity threshold
/// Returns true if the similarity exceeds the threshold
pub fn is_relevant(similarity: f64, threshold: f64) -> bool {
    similarity >= threshold
}

/// Build an offline query embedding for hybrid search using term frequency.
pub fn text_to_embedding(text: &str, dimensions: usize) -> Vec<f64> {
    let lowercase_text = text.to_lowercase();
    let mut freq: HashMap<&str, f64> = HashMap::new();
    let mut word_count = 0usize;
    for word in lowercase_text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
    {
        *freq.entry(word).or_insert(0.0) += 1.0;
        word_count += 1;
    }

    let mut embedding = vec![0.0; dimensions];
    for (word, count) in freq {
        let freq = count / word_count as f64;
        let hash = simple_hash(word);
        for i in 0..dimensions {
            // Distribute frequency across dimensions based on hash
            let idx = (hash + i * 31) % dimensions;
            let hash_val = hash.wrapping_mul((i + 1) as usize) as f64;
            embedding[idx] += freq * hash_val.cos();
        }
    }

    // Normalize embedding
    let magnitude: f64 = embedding.iter().map(|x| x * x).sum::<f64>().sqrt();
    if magnitude > 0.0 {
        for v in &mut embedding {
            *v /= magnitude;
        }
    }

    embedding
}

fn simple_hash(s: &str) -> usize {
    s.bytes().fold(0usize, |acc, b| {
        acc.wrapping_mul(31).wrapping_add(b as usize)
    })
}

/// Time-based fallback scoring when vectors are disabled
/// Combines recency, frequency, and importance
pub fn time_based_score(
    frequency: i32,
    last_mentioned: Option<i64>,
    importance: i32,
    now: i64,
) -> f64 {
    let recency_weight = 0.4;
    let frequency_weight = 0.4;
    let importance_weight = 0.2;

    // Recency score (exponential decay based on days since last mention)
    let recency_score = if let Some(last_ts) = last_mentioned {
        let days_elapsed = (now - last_ts) as f64 / 86400.0; // seconds per day
        (-0.1 * days_elapsed).exp().min(1.0)
    } else {
        0.0
    };

    // Normalize frequency (log scale)
    let frequency_score = if frequency > 0 {
        (frequency as f64).ln().min(10.0) / 10.0
    } else {
        0.0
    };

    // Normalize importance
    let importance_score = (importance as f64 / 10.0).min(1.0);

    recency_score * recency_weight
        + frequency_score * frequency_weight
        + importance_score * importance_weight
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cosine_similarity_identical() {
        let a = vec![1.0, 0.0, 0.0];
        let b = vec![1.0, 0.0, 0.0];
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 0.0001);
    }

    #[test]
    fn test_cosine_similarity_orthogonal() {
        let a = vec![1.0, 0.0, 0.0];
        let b = vec![0.0, 1.0, 0.0];
        assert!((cosine_similarity(&a, &b) - 0.0).abs() < 0.0001);
    }

    #[test]
    fn test_cosine_similarity_opposite() {
        let a = vec![1.0, 0.0, 0.0];
        let b = vec![-1.0, 0.0, 0.0];
        assert!((cosine_similarity(&a, &b) - (-1.0)).abs() < 0.0001);
    }

    #[test]
    fn test_is_relevant() {
        assert!(is_relevant(0.8, 0.7));
        assert!(!is_relevant(0.5, 0.7));
        assert!(is_relevant(0.7, 0.7)); // threshold is inclusive
    }

    #[test]
    fn test_text_to_embedding() {
        let text = "hello world hello";
        let emb = text_to_embedding(text, 128);
        assert_eq!(emb.len(), 128);

        // Check normalization
        let magnitude: f64 = emb.iter().map(|x| x * x).sum::<f64>().sqrt();
        assert!((magnitude - 1.0).abs() < 0.0001);
    }

    #[test]
    fn test_time_based_score() {
        let now = 1000000;

        // Recent memory with high frequency
        let score1 = time_based_score(10, Some(now - 86400), 8, now);
        assert!(score1 > 0.5);

        // Old memory with low frequency
        let score2 = time_based_score(1, Some(now - 86400 * 30), 2, now);
        assert!(score2 < 0.3);
    }

    #[test]
    fn test_text_embedding_consistency() {
        // Same text should produce same embedding
        let text = "hello world";
        let emb1 = text_to_embedding(text, 128);
        let emb2 = text_to_embedding(text, 128);

        let diff: f64 = emb1
            .iter()
            .zip(emb2.iter())
            .map(|(a, b)| (a - b).abs())
            .sum();
        assert!(diff < 0.0001);
    }

    #[test]
    fn test_similar_texts_produce_similar_embeddings() {
        let emb1 = text_to_embedding("I love programming in Python", 128);
        let emb2 = text_to_embedding("I enjoy coding with Python", 128);

        let similarity = cosine_similarity(&emb1, &emb2);
        // Similar texts should have high similarity
        assert!(similarity > 0.3);
    }
}
