//! The core's behaviour as clients see it, driven through its own functions on a [`Fixture`]:
//! Sessions and their panes, prompts reaching Pi, attachments, restarts.
//!
//! [`Fixture`]: crate::test_support::Fixture

mod attachments;
mod catalog;
mod claude;
mod codex;
mod idle_pis;
mod input_key;
mod lazy_terminals;
mod lifecycle;
mod opencode;
mod peers;
mod prompts;
mod transcripts;
