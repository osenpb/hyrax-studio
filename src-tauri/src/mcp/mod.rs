//! Acceso para IA (servidor MCP de Hyrax). Etapa M1: permisos, auditoría y el canal local. Diseño en `docs/MCP.md`.

pub mod audit;
pub mod backends;
pub mod channel;
pub mod commands;
pub mod consent;
pub mod grants;
pub mod kv_tools;
pub mod mask;
pub mod privileges;
pub mod tools;

#[cfg(test)]
mod live_tests;
