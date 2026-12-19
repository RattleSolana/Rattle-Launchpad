//! Token-2022 instructions for the tests: the mint with its metadata in
//! it, as SPEC-v3's Token-2022 launch tokens describes.

use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use std::str::FromStr;

pub fn token_2022() -> Address {
    Address::from_str("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").unwrap()
}
fn system_program() -> Address {
    Address::from_str("11111111111111111111111111111111").unwrap()
}

/// The mint's size: 165 (a base account's length, the mint padded to it),
/// the account-type byte, the metadata pointer (4 + 64) and the metadata
/// (4 + 32 + 32 + three 4-byte lengths and the strings + 4 for an empty
/// additional-metadata list).
pub fn mint_size(name: &str, symbol: &str, uri: &str) -> usize {
    165 + 1 + (4 + 64) + (4 + 32 + 32 + 4 + name.len() + 4 + symbol.len() + 4 + uri.len() + 4)
}
/// What the mint is created with: everything but the metadata, which
/// Token-2022 adds (reallocating) when it initializes it.
pub const MINT_WITH_POINTER: usize = 165 + 1 + 4 + 64;

pub fn borsh_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

pub fn create_account(payer: &Address, to: &Address, lamports: u64, space: u64, owner: &Address) -> Instruction {
    let mut data = vec![0u8; 4];
    data.extend_from_slice(&lamports.to_le_bytes());
    data.extend_from_slice(&space.to_le_bytes());
    data.extend_from_slice(owner.as_ref());
    Instruction { program_id: system_program(), accounts: vec![AccountMeta::new(*payer, true), AccountMeta::new(*to, true)], data }
}

pub fn init_metadata_pointer(mint: &Address, authority: &Address) -> Instruction {
    let mut data = vec![39, 0];
    data.extend_from_slice(authority.as_ref());
    data.extend_from_slice(mint.as_ref());
    Instruction { program_id: token_2022(), accounts: vec![AccountMeta::new(*mint, false)], data }
}

pub fn init_mint2(mint: &Address, decimals: u8, authority: &Address) -> Instruction {
    let mut data = vec![20, decimals];
    data.extend_from_slice(authority.as_ref());
    data.push(0);
    Instruction { program_id: token_2022(), accounts: vec![AccountMeta::new(*mint, false)], data }
}

pub fn init_metadata(mint: &Address, update_authority: &Address, mint_authority: &Address, name: &str, symbol: &str, uri: &str) -> Instruction {
    let mut data = vec![210, 225, 30, 162, 88, 184, 77, 141];
    borsh_str(&mut data, name);
    borsh_str(&mut data, symbol);
    borsh_str(&mut data, uri);
    Instruction {
        program_id: token_2022(),
        accounts: vec![
            AccountMeta::new(*mint, false),
            AccountMeta::new_readonly(*update_authority, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(*mint_authority, true),
        ],
        data,
    }
}

/// The metadata's update authority set to `new` (zeros: nobody).
pub fn update_metadata_authority(mint: &Address, authority: &Address, new: &Address) -> Instruction {
    let mut data = vec![215, 228, 166, 228, 84, 100, 86, 123];
    data.extend_from_slice(new.as_ref());
    Instruction { program_id: token_2022(), accounts: vec![AccountMeta::new(*mint, false), AccountMeta::new_readonly(*authority, true)], data }
}

pub fn remove_mint_authority(mint: &Address, authority: &Address) -> Instruction {
    Instruction { program_id: token_2022(), accounts: vec![AccountMeta::new(*mint, false), AccountMeta::new_readonly(*authority, true)], data: vec![6, 0, 0] }
}

pub fn init_account3(account: &Address, mint: &Address, owner: &Address) -> Instruction {
    let mut data = vec![18];
    data.extend_from_slice(owner.as_ref());
    Instruction { program_id: token_2022(), accounts: vec![AccountMeta::new(*account, false), AccountMeta::new_readonly(*mint, false)], data }
}

pub fn mint_to(mint: &Address, to: &Address, authority: &Address, amount: u64) -> Instruction {
    let mut data = vec![7];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction { program_id: token_2022(), accounts: vec![AccountMeta::new(*mint, false), AccountMeta::new(*to, false), AccountMeta::new_readonly(*authority, true)], data }
}

pub fn transfer(from: &Address, to: &Address, owner: &Address, amount: u64) -> Instruction {
    let mut data = vec![3];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction { program_id: token_2022(), accounts: vec![AccountMeta::new(*from, false), AccountMeta::new(*to, false), AccountMeta::new_readonly(*owner, true)], data }
}

