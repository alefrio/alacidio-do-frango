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
DATABASE_SSL_CA_BASE64=<certificado CA oficial do Supabase em Base64, uma linha>
# Opcional: fallback legado se DATABASE_SSL_CA_BASE64 não estiver definida
DATABASE_SSL_CA=<certificado CA oficial do Supabase em PEM>
```

Para gerar uma chave de sessão localmente sem adicioná-la ao projeto:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

O painel fica em `/admin`. Em ambiente local, use `npm run dev` para executar o Netlify Dev e as Functions.

## PostgreSQL

Configure um banco PostgreSQL gerenciado e defina `DATABASE_URL` e `DATABASE_SSL_CA_BASE64` no Netlify e no ambiente local. A variável contém o arquivo PEM oficial codificado em Base64 numa única linha, sem espaços nem aspas externas. `DATABASE_SSL_CA` continua disponível como fallback legado, mas `DATABASE_SSL_CA_BASE64` tem prioridade sempre que estiver definida. A decodificação Base64 e o UTF-8 são estritos; conteúdo inválido é rejeitado sem correções silenciosas.

Para o Netlify, use a URI **Transaction pooler** do Supabase (porta `6543`) nas Functions; o cliente usa consultas sem prepared statements nomeadas, compatíveis com esse modo, e exige TLS com validação da CA e do hostname. Os parâmetros SSL da URL são removidos para impedir que sobrescrevam essa política. Para executar migrations, prefira a conexão direta ou o pooler de sessão, conforme a recomendação do Supabase; o runner usa as mesmas opções TLS.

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
- `DATABASE_SSL_CA_BASE64`: arquivo PEM oficial do Supabase codificado em Base64 numa única linha.
- `DATABASE_SSL_CA`: conteúdo PEM legado, usado somente se `DATABASE_SSL_CA_BASE64` não estiver definida.

No Supabase, abra o projeto correto, acesse **Database → Settings → SSL Configuration** e baixe o certificado pelo botão **Download Certificate**. Use somente esse arquivo oficial do Dashboard.

No PowerShell do Windows, gere uma única linha Base64 sem imprimir o certificado no terminal:

```powershell
$caPath = Join-Path $HOME 'Downloads\prod-ca-2021.crt'
$caBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($caPath))
```

Para cadastrar diretamente no projeto Netlify conectado, sem exibir o valor:

```powershell
netlify env:set DATABASE_SSL_CA_BASE64 "$caBase64" --site alacidio-do-frango --context production --scope functions --secret --force
```

Ou copie `$caBase64` com `Set-Clipboard -Value $caBase64` e cole como `DATABASE_SSL_CA_BASE64` em **Site configuration → Environment variables**. Configure `DATABASE_URL` e a CA no contexto de deploy correto, com escopo **Functions**. Variáveis declaradas somente em `netlify.toml` não são disponibilizadas às Functions. Faça um novo deploy após alterar variáveis.

As Functions e `npm run db:migrate` leem `DATABASE_URL` e priorizam `DATABASE_SSL_CA_BASE64`, usando `DATABASE_SSL_CA` apenas como fallback. Base64 inválido, CA inválida, falha de autenticação/conexão e migration ausente retornam erros distintos e sem incluir a URL ou a senha na resposta.

Documentação oficial: [conectar ao PostgreSQL e validar SSL](https://supabase.com/docs/guides/database/connecting-to-postgres#ssl) e [configurações SSL do banco](https://supabase.com/dashboard/project/_/database/settings).

O Netlify fornece o armazenamento de Blobs para as configurações e sessões. Não envie `.env` ou credenciais ao Git.
