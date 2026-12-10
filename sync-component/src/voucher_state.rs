//! Voucher posting state machine (design v5.1 §6). Pure: each function returns
//! the next state or an error. The inbox database and the books are not touched here.

use std::collections::BTreeSet;

pub const POSTING_TIMEOUT_MS: u64 = 10 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Received,
    Review,
    Posting,
    Posted,
    Discarded,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Voucher {
    pub state: State,
    pub payload_hash: String,
    pub review_lock_hash: Option<String>,
    pub review_locked_at: Option<u64>,
    pub posting_started_at: Option<u64>,
    pub awaiting_commit_recovery: bool,
    pub official_number: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    StateConflict(String),
    LockMismatch,
    NumberingGap { expected: u64, got: u64 },
    Integrity(String),
    RecoveryNotAllowed(String),
}

/// Numbers already committed through commit_post, including the migration seed.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PostedNumbers {
    numbers: BTreeSet<u64>,
}

impl PostedNumbers {
    pub fn new(initial: &[u64]) -> Self {
        Self { numbers: initial.iter().copied().collect() }
    }

    pub fn max(&self) -> Option<u64> {
        self.numbers.iter().next_back().copied()
    }

    /// Empty register: 1. Otherwise max + 1 (design CV2).
    pub fn next_expected(&self) -> u64 {
        self.max().map_or(1, |m| m + 1)
    }

    /// All committed numbers, in ascending order.
    pub fn numbers(&self) -> impl Iterator<Item = u64> + '_ {
        self.numbers.iter().copied()
    }

    fn insert(&mut self, n: u64) {
        self.numbers.insert(n);
    }
}

pub fn new_voucher(payload_hash: &str) -> Voucher {
    Voucher {
        state: State::Received,
        payload_hash: payload_hash.to_string(),
        review_lock_hash: None,
        review_locked_at: None,
        posting_started_at: None,
        awaiting_commit_recovery: false,
        official_number: None,
    }
}

/// Start a review. Idempotent on REVIEW: keeps the original lock time (CV1).
pub fn start_review(v: &Voucher, now: u64) -> Result<Voucher, Error> {
    match v.state {
        State::Review => Ok(Voucher { awaiting_commit_recovery: false, ..v.clone() }),
        State::Received => Ok(Voucher {
            state: State::Review,
            review_lock_hash: Some(v.payload_hash.clone()),
            review_locked_at: Some(now),
            awaiting_commit_recovery: false,
            ..v.clone()
        }),
        s => Err(Error::StateConflict(format!("cannot review a voucher in {s:?}"))),
    }
}

/// Begin posting. A retry while already POSTING changes nothing.
pub fn begin_post(v: &Voucher, now: u64) -> Result<Voucher, Error> {
    match v.state {
        State::Posting => Ok(v.clone()),
        State::Review => {
            if v.review_lock_hash.as_deref() != Some(v.payload_hash.as_str()) {
                return Err(Error::LockMismatch);
            }
            Ok(Voucher {
                state: State::Posting,
                posting_started_at: Some(now),
                awaiting_commit_recovery: false,
                ..v.clone()
            })
        }
        s => Err(Error::StateConflict(format!("cannot post a voucher in {s:?}"))),
    }
}

/// commit_post (design C2, M1, CV1). Accepted from POSTING with a matching lock,
/// or from REVIEW only when a posting timeout set the recovery flag.
/// An exact retry of a committed post changes nothing.
pub fn commit_post(v: &Voucher, posted: &mut PostedNumbers, n: u64, payload_hash: &str) -> Result<Voucher, Error> {
    match v.state {
        State::Posted => {
            return if v.official_number == Some(n) {
                Ok(v.clone())
            } else {
                Err(Error::Integrity("voucher is already posted with a different number".into()))
            };
        }
        State::Discarded => return Err(Error::Integrity("voucher was discarded".into())),
        _ => {}
    }
    let from_posting = v.state == State::Posting;
    let from_recovery = v.state == State::Review && v.awaiting_commit_recovery;
    if !from_posting && !from_recovery {
        return Err(Error::RecoveryNotAllowed(format!("commit_post not allowed from {:?}", v.state)));
    }
    if v.review_lock_hash.as_deref() != Some(payload_hash) || payload_hash != v.payload_hash {
        return Err(Error::LockMismatch);
    }
    let expected = posted.next_expected();
    if n != expected {
        return Err(Error::NumberingGap { expected, got: n });
    }
    posted.insert(n);
    Ok(Voucher {
        state: State::Posted,
        official_number: Some(n),
        awaiting_commit_recovery: false,
        ..v.clone()
    })
}

/// A POSTING voucher past the timeout reverts to REVIEW and may only be recovered by commit_post (M1).
pub fn timeout_posting(v: &Voucher, now: u64) -> Voucher {
    match (v.state, v.posting_started_at) {
        (State::Posting, Some(started)) if now.saturating_sub(started) >= POSTING_TIMEOUT_MS => Voucher {
            state: State::Review,
            awaiting_commit_recovery: true,
            ..v.clone()
        },
        _ => v.clone(),
    }
}

/// Operator unlock: REVIEW → RECEIVED. Refused during POSTING (H4).
pub fn unlock(v: &Voucher) -> Result<Voucher, Error> {
    match v.state {
        State::Posting => Err(Error::StateConflict("cannot unlock while posting".into())),
        State::Review => Ok(Voucher {
            state: State::Received,
            review_lock_hash: None,
            review_locked_at: None,
            awaiting_commit_recovery: false,
            ..v.clone()
        }),
        s => Err(Error::StateConflict(format!("cannot unlock a voucher in {s:?}"))),
    }
}

/// Discard: refused during POSTING (H3).
pub fn discard(v: &Voucher) -> Result<Voucher, Error> {
    match v.state {
        State::Posting => Err(Error::StateConflict("cannot discard while posting".into())),
        State::Received | State::Review => Ok(Voucher {
            state: State::Discarded,
            awaiting_commit_recovery: false,
            ..v.clone()
        }),
        s => Err(Error::StateConflict(format!("cannot discard a voucher in {s:?}"))),
    }
}

/// Reason an incoming edit is refused (C3, option a). None means it may apply.
pub fn edit_rejection(v: &Voucher) -> Option<&'static str> {
    match v.state {
        State::Received => None,
        State::Review => Some("REVIEW_IN_PROGRESS"),
        State::Posting => Some("POSTING"),
        State::Posted => Some("POSTED"),
        State::Discarded => Some("DISCARDED"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_000_000;

    #[test]
    fn first_post_on_empty_register_is_number_one() {
        let mut posted = PostedNumbers::default();
        let mut v = start_review(&new_voucher("h1"), NOW).unwrap();
        v = begin_post(&v, NOW).unwrap();
        v = commit_post(&v, &mut posted, 1, "h1").unwrap();
        assert_eq!(v.state, State::Posted);
        assert_eq!(v.official_number, Some(1));
    }

    #[test]
    fn after_seed_52_next_is_53_and_one_is_a_gap() {
        let mut posted = PostedNumbers::new(&[52]);
        let v = begin_post(&start_review(&new_voucher("h2"), NOW).unwrap(), NOW).unwrap();
        assert_eq!(
            commit_post(&v, &mut posted, 1, "h2"),
            Err(Error::NumberingGap { expected: 53, got: 1 })
        );
        let v = commit_post(&v, &mut posted, 53, "h2").unwrap();
        assert_eq!(v.official_number, Some(53));
    }

    #[test]
    fn start_review_on_reviewed_voucher_keeps_lock_time() {
        let first = start_review(&new_voucher("h3"), NOW).unwrap();
        let again = start_review(&first, NOW + 99_999).unwrap();
        assert_eq!(again.review_locked_at, Some(NOW));
        assert_eq!(again.review_lock_hash.as_deref(), Some("h3"));
    }

    #[test]
    fn commit_from_review_without_timeout_is_refused() {
        let v = start_review(&new_voucher("h4"), NOW).unwrap();
        assert_eq!(
            commit_post(&v, &mut PostedNumbers::default(), 1, "h4"),
            Err(Error::RecoveryNotAllowed("commit_post not allowed from Review".into()))
        );
    }

    #[test]
    fn stale_commit_after_timeout_and_rereview_is_refused() {
        let mut posted = PostedNumbers::default();
        let v = begin_post(&start_review(&new_voucher("h5"), NOW).unwrap(), NOW).unwrap();
        let v = timeout_posting(&v, NOW + POSTING_TIMEOUT_MS);
        assert_eq!(v.state, State::Review);
        assert!(v.awaiting_commit_recovery);
        let v = start_review(&v, NOW + POSTING_TIMEOUT_MS + 5).unwrap();
        assert!(!v.awaiting_commit_recovery);
        assert!(commit_post(&v, &mut posted, 1, "h5").is_err());
    }

    #[test]
    fn commit_during_recovery_is_accepted_after_timeout() {
        let mut posted = PostedNumbers::default();
        let v = begin_post(&start_review(&new_voucher("h6"), NOW).unwrap(), NOW).unwrap();
        let v = timeout_posting(&v, NOW + POSTING_TIMEOUT_MS);
        let v = commit_post(&v, &mut posted, 1, "h6").unwrap();
        assert_eq!(v.state, State::Posted);
    }

    #[test]
    fn commit_retry_is_idempotent_and_other_number_is_integrity_error() {
        let mut posted = PostedNumbers::default();
        let v = begin_post(&start_review(&new_voucher("h7"), NOW).unwrap(), NOW).unwrap();
        let v = commit_post(&v, &mut posted, 1, "h7").unwrap();
        assert_eq!(commit_post(&v, &mut posted, 1, "h7").unwrap(), v);
        assert!(matches!(commit_post(&v, &mut posted, 2, "h7"), Err(Error::Integrity(_))));
    }

    #[test]
    fn unlock_and_discard_are_refused_while_posting() {
        let v = begin_post(&start_review(&new_voucher("h8"), NOW).unwrap(), NOW).unwrap();
        assert!(matches!(unlock(&v), Err(Error::StateConflict(_))));
        assert!(matches!(discard(&v), Err(Error::StateConflict(_))));
    }

    #[test]
    fn unlock_returns_reviewed_voucher_to_received_and_edits_apply() {
        let v = unlock(&start_review(&new_voucher("h9"), NOW).unwrap()).unwrap();
        assert_eq!(v.state, State::Received);
        assert_eq!(edit_rejection(&v), None);
    }

    #[test]
    fn edit_rejection_reason_matches_each_state() {
        let received = new_voucher("h10");
        let review = start_review(&received, NOW).unwrap();
        let posting = begin_post(&review, NOW).unwrap();
        let posted = commit_post(&posting, &mut PostedNumbers::default(), 1, "h10").unwrap();
        assert_eq!(edit_rejection(&received), None);
        assert_eq!(edit_rejection(&review), Some("REVIEW_IN_PROGRESS"));
        assert_eq!(edit_rejection(&posting), Some("POSTING"));
        assert_eq!(edit_rejection(&posted), Some("POSTED"));
        assert_eq!(edit_rejection(&discard(&new_voucher("h11")).unwrap()), Some("DISCARDED"));
    }
}
