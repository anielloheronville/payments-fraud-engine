/**
 * A leitura da tela "Ao vivo": os números, o que eles dizem e os problemas de uma leitura para a
 * outra. O painel empacota este arquivo para o navegador, e o vigia de alertas roda o mesmo código
 * no servidor. Por isso nada aqui pode depender do Node, do banco ou do Kafka.
 */
export * from './alert-log.js';
export * from './alert-phrases.js';
export * from './language.js';
export * from './live.js';
export * from './live-status.js';
export * from './text.js';
