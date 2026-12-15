# Alacídio do Frango

Loja estática hospedada no Netlify, com funções server-side para autenticação administrativa e operações da loja.

## Persistência

- Catálogo, preços, fotos e informações públicas da loja continuam no Netlify Blobs.
- Sessões e limite de tentativas do painel usam Netlify Blobs; a senha e a chave de sessão ficam somente nas variáveis de ambiente do servidor.
- Pedidos, itens, histórico de situação, estoque e lançamentos financeiros ficam em PostgreSQL.
- Um pedido é gravado como pendente antes de abrir o WhatsApp. Pedidos antigos enviados diretamente pelo WhatsApp não foram armazenados e não podem ser recuperados pelo site.
- O formulário atual não solicita telefone do cliente; esse campo permanecerá vazio nos pedidos.

## Desenvolvimento e testes

Requer Node.js 24 ou superior e npm.

```powershell
npm ci
npm test
npm run dev
```

Crie um `.env` local (ignorado pelo Git) com:

```text
ADMIN_PASSWORD=<senha forte com pelo menos 16 caracteres>
ADMIN_SESSION_SECRET=<segredo aleatório com pelo menos 32 bytes>
DATABASE_URL=<URL de conexão PostgreSQL>
DATABASE_SSL_CA=<certificado CA oficial do Supabase em PEM>
```

Para gerar uma chave de sessão localmente sem adicioná-la ao projeto:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

O painel fica em `/admin`. Em ambiente local, use `npm run dev` para executar o Netlify Dev e as Functions.

## PostgreSQL

Configure um banco PostgreSQL gerenciado e defina `DATABASE_URL` e `DATABASE_SSL_CA` no Netlify e no ambiente local. Para o Netlify, use a URI **Transaction pooler** do Supabase (porta `6543`) nas Functions; o cliente usa consultas sem prepared statements nomeadas, compatíveis com esse modo, e exige TLS com validação da CA e do hostname. Os parâmetros SSL da URL são removidos para impedir que sobrescrevam essa política. Para executar migrations, prefira a conexão direta ou o pooler de sessão, conforme a recomendação do Supabase; o runner usa as mesmas opções TLS.

Antes de ativar pedidos e módulos administrativos, aplique as migrations de forma explícita:

```powershell
npm run db:migrate
```

O runner aplica migrations transacionalmente, usa um advisory lock e registra as migrations executadas na tabela `schema_migrations`. Ele não é executado automaticamente no deploy. A migration inicial cria tabelas e índices e não insere pedidos, estoque ou valores fictícios.

Sem `DATABASE_URL` e sem a migration aplicada, o catálogo continua disponível, mas as operações de pedidos, estoque, financeiro e relatórios retornam erro explícito até o banco ser configurado.

## Netlify

O `netlify.toml` publica a raiz do projeto (`publish = "."`) e usa `netlify/functions`. Não há comando de build. Configure no painel do Netlify, como variáveis protegidas:

- `ADMIN_PASSWORD`: senha forte do proprietário, com pelo menos 16 caracteres.
- `ADMIN_SESSION_SECRET`: chave aleatória com pelo menos 32 bytes; não reutilize a senha.
- `DATABASE_URL`: URL privada do PostgreSQL.
- `DATABASE_SSL_CA`: conteúdo PEM do certificado CA raiz baixado nas configurações de SSL do projeto Supabase.

No Supabase, abra o projeto correto, acesse **Database → Settings → SSL Configuration** e baixe o certificado pelo botão **Download Certificate**. Use somente esse arquivo oficial do Dashboard; copie o conteúdo PEM completo, incluindo `-----BEGIN CERTIFICATE-----` e `-----END CERTIFICATE-----`, para o valor de `DATABASE_SSL_CA`. Não use certificados de terceiros nem remova a validação TLS.

`DATABASE_URL` e `DATABASE_SSL_CA` precisam estar disponíveis no contexto de deploy correto e ter o escopo **Functions**. Cadastre ambas em **Site configuration → Environment variables** no Netlify; variáveis declaradas somente em `netlify.toml` não são disponibilizadas às Functions. Depois de criar ou alterar qualquer variável, faça um novo deploy para que a Function receba os valores.

As Functions e `npm run db:migrate` leem `DATABASE_URL` e `DATABASE_SSL_CA`. URL ou CA ausente/inválida, falha de autenticação/conexão e migration ausente retornam erros distintos e sem incluir a URL ou a senha na resposta.

Documentação oficial: [conectar ao PostgreSQL e validar SSL](https://supabase.com/docs/guides/database/connecting-to-postgres#ssl) e [configurações SSL do banco](https://supabase.com/dashboard/project/_/database/settings).

O Netlify fornece o armazenamento de Blobs para as configurações e sessões. Não envie `.env` ou credenciais ao Git.
