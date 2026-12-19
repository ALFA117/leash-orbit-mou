#![no_std]
//! Vendored from OpenZeppelin/stellar-contracts examples/multisig-smart-account/account
//! at a6e004220a5fa5319ab400aa509d24229fa3ba4a (MIT).

pub mod contract;
pub use contract::*;

#[cfg(test)]
mod test;
