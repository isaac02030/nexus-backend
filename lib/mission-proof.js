// Prova padrão das missões NOVAS criadas pelo servidor, quando o pedido
// não escolhe uma. O DEFAULT da coluna no banco continua 'self_report'
// (migrações 001 e 020). Este arquivo não mexe no banco: o INSERT manda
// o valor, então o padrão da coluna não entra e missão já gravada fica igual.

const DEFAULT_PROOF_MODE = 'text_note';

module.exports = { DEFAULT_PROOF_MODE };
