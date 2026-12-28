import { compose, TEMPLATE_DATABASE as TEMPLATE } from './stack.js';

export default function setup(): () => void {
  const teardown = () => compose('down', '-v');
  teardown(); // sobras de uma execução interrompida
  try {
    compose('up', '-d', '--wait', 'postgres', 'kafka');
    // Uma cópia do banco recém-criado, para os testes que precisam de mais de um banco.
    compose('exec', '-T', 'postgres', 'createdb', '-U', 'postgres', '-T', 'payments_db', TEMPLATE);
    compose('run', '--rm', '-T', 'kafka-init');
  } catch (error) {
    teardown();
    throw error;
  }
  return teardown;
}
