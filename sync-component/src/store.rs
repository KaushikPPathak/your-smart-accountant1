//! The inbox database (design §6): an encrypted SQLite file (SQLCipher) holding
//! vouchers, the numbers already posted, and the decisions queued for the phone.
//!
//! Every posting step is a single transaction: the voucher, the number record and
//! the decision are written together or not at all.

use crate::voucher_state::{self as vs, PostedNumbers, State, Voucher};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::fmt;
use std::path::Path;

#[derive(Debug)]
pub enum StoreError {
    Sqlite(rusqlite::Error),
    Wrong(&'static str),
    Rule(vs::Error),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::Sqlite(e) => write!(f, "database error: {e}"),
            StoreError::Wrong(m) => write!(f, "{m}"),
            StoreError::Rule(e) => write!(f, "{e:?}"),
        }
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Sqlite(e)
    }
}

/// A voucher as the inbox keeps it: the protocol identity plus the posting state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredVoucher {
    pub draft_id: String,
    pub device_id: String,
    pub epoch_id: String,
    pub seq: i64,
    pub payload: Vec<u8>,
    pub voucher: Voucher,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub id: i64,
    pub draft_id: String,
    pub decision: String,
    pub official_number: Option<u64>,
}

pub struct Store {
    conn: Connection,
}

fn state_str(s: State) -> &'static str {
    match s {
        State::Received => "RECEIVED",
        State::Review => "REVIEW",
        State::Posting => "POSTING",
        State::Posted => "POSTED",
        State::Discarded => "DISCARDED",
    }
}

fn parse_state(s: &str) -> Result<State, StoreError> {
    Ok(match s {
        "RECEIVED" => State::Received,
        "REVIEW" => State::Review,
        "POSTING" => State::Posting,
        "POSTED" => State::Posted,
        "DISCARDED" => State::Discarded,
        _ => return Err(StoreError::Wrong("unknown voucher state in database")),
    })
}

fn hex_key(key: &[u8; 32]) -> String {
    let mut s = String::from("x'");
    for b in key {
        s.push_str(&format!("{b:02x}"));
    }
    s.push('\'');
    s
}

impl Store {
    /// Open or create the encrypted database. A wrong key is reported at open time.
    pub fn open(path: &Path, key: &[u8; 32]) -> Result<Store, StoreError> {
        let conn = Connection::open(path)?;
        conn.execute_batch(&format!("PRAGMA key = \"{}\";", hex_key(key).replace('"', "")))?;
        // With a wrong key, the first read fails. This is the only check on the key.
        conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))
            .map_err(|_| StoreError::Wrong("database key is wrong, or the file is not an encrypted inbox"))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS vouchers (
                 draft_id TEXT PRIMARY KEY,
                 device_id TEXT NOT NULL,
                 epoch_id TEXT NOT NULL,
                 seq INTEGER NOT NULL,
                 payload BLOB NOT NULL,
                 state TEXT NOT NULL,
                 payload_hash TEXT NOT NULL,
                 review_lock_hash TEXT,
                 review_locked_at INTEGER,
                 posting_started_at INTEGER,
                 awaiting_commit_recovery INTEGER NOT NULL DEFAULT 0,
                 official_number INTEGER
             );
             CREATE TABLE IF NOT EXISTS posted_numbers (
                 n INTEGER PRIMARY KEY
             );
             CREATE TABLE IF NOT EXISTS decisions (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 draft_id TEXT NOT NULL,
                 decision TEXT NOT NULL,
                 official_number INTEGER
             );
             CREATE TABLE IF NOT EXISTS seen_versions (
                 draft_id TEXT NOT NULL,
                 payload_hash BLOB NOT NULL,
                 msg_id TEXT NOT NULL,
                 from_seq INTEGER NOT NULL,
                 to_seq INTEGER NOT NULL,
                 PRIMARY KEY (draft_id, payload_hash)
             );
             CREATE TABLE IF NOT EXISTS seq_state (
                 device_id TEXT NOT NULL,
                 epoch_id TEXT NOT NULL,
                 highest_seq INTEGER NOT NULL,
                 PRIMARY KEY (device_id, epoch_id)
             );",
        )?;
        Ok(Store { conn })
    }

    pub fn insert_voucher(&self, v: &StoredVoucher) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO vouchers (draft_id, device_id, epoch_id, seq, payload, state, payload_hash,
                review_lock_hash, review_locked_at, posting_started_at, awaiting_commit_recovery, official_number)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                v.draft_id, v.device_id, v.epoch_id, v.seq, v.payload, state_str(v.voucher.state),
                v.voucher.payload_hash, v.voucher.review_lock_hash, v.voucher.review_locked_at.map(|x| x as i64),
                v.voucher.posting_started_at.map(|x| x as i64), v.voucher.awaiting_commit_recovery as i64,
                v.voucher.official_number.map(|x| x as i64),
            ],
        )?;
        Ok(())
    }

    pub fn voucher(&self, draft_id: &str) -> Result<Option<StoredVoucher>, StoreError> {
        load_voucher(&self.conn, draft_id)
    }

    pub fn posted_numbers(&self) -> Result<PostedNumbers, StoreError> {
        load_posted(&self.conn)
    }

    pub fn pending_decisions(&self) -> Result<Vec<Decision>, StoreError> {
        let mut stmt = self.conn.prepare("SELECT id, draft_id, decision, official_number FROM decisions ORDER BY id")?;
        let rows = stmt.query_map([], |r| {
            Ok(Decision {
                id: r.get(0)?,
                draft_id: r.get(1)?,
                decision: r.get(2)?,
                official_number: r.get::<_, Option<i64>>(3)?.map(|x| x as u64),
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Remove a decision once the phone has acknowledged it.
    pub fn remove_decision(&self, id: i64) -> Result<(), StoreError> {
        self.conn.execute("DELETE FROM decisions WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Run several writes as one transaction. If `f` returns an error, nothing is written.
    pub fn with_tx<T, E, F>(&mut self, f: F) -> Result<T, E>
    where
        E: From<StoreError>,
        F: FnOnce(&Transaction) -> Result<T, E>,
    {
        let tx = self.conn.transaction().map_err(|e| E::from(StoreError::Sqlite(e)))?;
        let out = f(&tx)?;
        tx.commit().map_err(|e| E::from(StoreError::Sqlite(e)))?;
        Ok(out)
    }

    /// One posting or review step, as a single transaction. The rule function runs
    /// on the stored state; if it fails, nothing is written.
    pub fn transition<F>(&mut self, draft_id: &str, rule: F) -> Result<StoredVoucher, StoreError>
    where
        F: FnOnce(&Voucher, &mut PostedNumbers) -> Result<Voucher, vs::Error>,
    {
        let tx = self.conn.transaction()?;
        let current = load_voucher(&tx, draft_id)?.ok_or(StoreError::Wrong("unknown voucher"))?;
        let mut posted = load_posted(&tx)?;
        let before_state = current.voucher.state;
        let next = rule(&current.voucher, &mut posted).map_err(StoreError::Rule)?;
        let updated = StoredVoucher { voucher: next.clone(), ..current };
        save_voucher(&tx, &updated)?;
        for n in posted.numbers() {
            tx.execute("INSERT OR IGNORE INTO posted_numbers (n) VALUES (?1)", params![n as i64])?;
        }
        if before_state != next.state {
            match next.state {
                State::Posted => queue(&tx, draft_id, "POSTED", next.official_number)?,
                State::Discarded => queue(&tx, draft_id, "DISCARDED", None)?,
                _ => {}
            }
        }
        tx.commit()?;
        Ok(updated)
    }
}

fn queue(tx: &Transaction, draft_id: &str, decision: &str, number: Option<u64>) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO decisions (draft_id, decision, official_number) VALUES (?1, ?2, ?3)",
        params![draft_id, decision, number.map(|x| x as i64)],
    )?;
    Ok(())
}

fn load_posted(conn: &Connection) -> Result<PostedNumbers, StoreError> {
    let mut stmt = conn.prepare("SELECT n FROM posted_numbers ORDER BY n")?;
    let nums: Vec<u64> = stmt.query_map([], |r| r.get::<_, i64>(0))?.map(|x| x.map(|n| n as u64)).collect::<Result<_, _>>()?;
    Ok(PostedNumbers::new(&nums))
}

fn load_voucher(conn: &Connection, draft_id: &str) -> Result<Option<StoredVoucher>, StoreError> {
    let row = conn
        .query_row(
            "SELECT device_id, epoch_id, seq, payload, state, payload_hash, review_lock_hash, review_locked_at,
                    posting_started_at, awaiting_commit_recovery, official_number
             FROM vouchers WHERE draft_id = ?1",
            params![draft_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, Vec<u8>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<i64>>(7)?,
                    r.get::<_, Option<i64>>(8)?,
                    r.get::<_, i64>(9)?,
                    r.get::<_, Option<i64>>(10)?,
                ))
            },
        )
        .optional()?;
    let Some((device_id, epoch_id, seq, payload, state, payload_hash, lock, locked_at, posting_at, recovery, number)) = row else {
        return Ok(None);
    };
    Ok(Some(StoredVoucher {
        draft_id: draft_id.to_string(),
        device_id,
        epoch_id,
        seq,
        payload,
        voucher: Voucher {
            state: parse_state(&state)?,
            payload_hash,
            review_lock_hash: lock,
            review_locked_at: locked_at.map(|x| x as u64),
            posting_started_at: posting_at.map(|x| x as u64),
            awaiting_commit_recovery: recovery != 0,
            official_number: number.map(|x| x as u64),
        },
    }))
}

fn save_voucher(tx: &Transaction, v: &StoredVoucher) -> Result<(), StoreError> {
    tx.execute(
        "UPDATE vouchers SET state = ?2, payload_hash = ?3, review_lock_hash = ?4, review_locked_at = ?5,
            posting_started_at = ?6, awaiting_commit_recovery = ?7, official_number = ?8
         WHERE draft_id = ?1",
        params![
            v.draft_id, state_str(v.voucher.state), v.voucher.payload_hash, v.voucher.review_lock_hash,
            v.voucher.review_locked_at.map(|x| x as i64), v.voucher.posting_started_at.map(|x| x as i64),
            v.voucher.awaiting_commit_recovery as i64, v.voucher.official_number.map(|x| x as i64),
        ],
    )?;
    Ok(())
}

/// Persistent duplicate detection (seen_versions). Returns the original record if
/// (draft_id, payload_hash) was seen before; otherwise records it and returns None.
pub fn seen_or_record(
    tx: &Transaction,
    draft_id: &str,
    payload_hash: &[u8; 32],
    msg_id: &str,
    from_seq: i64,
    to_seq: i64,
) -> Result<Option<(String, i64, i64)>, StoreError> {
    let existing = tx
        .query_row(
            "SELECT msg_id, from_seq, to_seq FROM seen_versions WHERE draft_id = ?1 AND payload_hash = ?2",
            params![draft_id, &payload_hash[..]],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)),
        )
        .optional()?;
    if existing.is_some() {
        return Ok(existing);
    }
    tx.execute(
        "INSERT INTO seen_versions (draft_id, payload_hash, msg_id, from_seq, to_seq) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![draft_id, &payload_hash[..], msg_id, from_seq, to_seq],
    )?;
    Ok(None)
}

pub fn highest_seq(tx: &Transaction, device_id: &str, epoch_id: &str) -> Result<i64, StoreError> {
    Ok(tx
        .query_row(
            "SELECT highest_seq FROM seq_state WHERE device_id = ?1 AND epoch_id = ?2",
            params![device_id, epoch_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0))
}

pub fn set_highest_seq(tx: &Transaction, device_id: &str, epoch_id: &str, seq: i64) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO seq_state (device_id, epoch_id, highest_seq) VALUES (?1, ?2, ?3)
         ON CONFLICT(device_id, epoch_id) DO UPDATE SET highest_seq = MAX(highest_seq, excluded.highest_seq)",
        params![device_id, epoch_id, seq],
    )?;
    Ok(())
}

pub fn read_voucher(tx: &Transaction, draft_id: &str) -> Result<Option<StoredVoucher>, StoreError> {
    load_voucher(tx, draft_id)
}

pub fn write_voucher(tx: &Transaction, v: &StoredVoucher) -> Result<(), StoreError> {
    save_voucher(tx, v)
}

pub fn insert_new_voucher(tx: &Transaction, v: &StoredVoucher) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO vouchers (draft_id, device_id, epoch_id, seq, payload, state, payload_hash,
            review_lock_hash, review_locked_at, posting_started_at, awaiting_commit_recovery, official_number)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            v.draft_id, v.device_id, v.epoch_id, v.seq, v.payload, state_str(v.voucher.state),
            v.voucher.payload_hash, v.voucher.review_lock_hash, v.voucher.review_locked_at.map(|x| x as i64),
            v.voucher.posting_started_at.map(|x| x as i64), v.voucher.awaiting_commit_recovery as i64,
            v.voucher.official_number.map(|x| x as i64),
        ],
    )?;
    Ok(())
}
