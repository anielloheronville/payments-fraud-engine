-- Contas de exemplo para testar a API à mão no ambiente local. Pode ser executado mais de uma vez.
--   docker compose exec -T postgres psql -U postgres -d payments_db < db/dev-accounts.sql
INSERT INTO accounts (id, external_ref, account_type) VALUES
    ('550e8400-e29b-41d4-a716-446655440000', 'dev-cliente',   'CUSTOMER'),
    ('550e8400-e29b-41d4-a716-446655440002', 'dev-cliente-2', 'CUSTOMER'),
    ('550e8400-e29b-41d4-a716-446655440003', 'dev-cliente-3', 'CUSTOMER'),
    ('770e8400-e29b-41d4-a716-446655440099', 'dev-loja',      'MERCHANT')
ON CONFLICT DO NOTHING;
