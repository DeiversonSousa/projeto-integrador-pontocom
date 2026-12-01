import { Request, Response } from 'express';
import { PoolClient } from 'pg';
import { query, pool } from '../config/db';
import { AuthRequest } from '../middlewares/authMiddleware';
import { GeoService } from '../services/geoService';
import { SocketService } from '../services/socketService';

async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function extractBairroFromEndereco(endereco?: string | null): string {
  if (!endereco) return 'Região próxima';
  const str = String(endereco).trim();
  const setorMatch = str.match(/(Setor[^,\n]+|Jardim[^,\n]+|Vila[^,\n]+|Parque[^,\n]+|Residencial[^,\n]+|Centro)/i);
  if (setorMatch) return setorMatch[1].trim();
  const parts = str.split(/[-–,]/).map(s => s.trim()).filter(Boolean);
  if (parts.length >= 2) return parts[parts.length - 1];
  return 'Região próxima';
}

function maskPhoneValue(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length >= 10) {
    const ddd = digits.slice(0, 2);
    const last4 = digits.slice(-4);
    return `(${ddd}) ****-${last4}`;
  }
  return '****';
}

function sanitizePublicationPrivacy(pub: any, isUnlocked: boolean): any {
  if (!pub) return pub;
  const sanitized = {
    ...pub,
    has_telefone: Boolean(pub.contato_telefone),
    has_whatsapp: Boolean(pub.contato_whatsapp)
  };

  if (!isUnlocked) {
    sanitized.contato_telefone = maskPhoneValue(pub.contato_telefone);
    sanitized.contato_whatsapp = null;
    sanitized.contato_email = null;
    if ('autor_email' in sanitized) {
      sanitized.autor_email = null;
    }
    if ('autor_telefone' in sanitized) {
      sanitized.autor_telefone = null;
    }
  }

  if (pub.categoria_chave === 'SOLICITACAO' && !isUnlocked) {
    const bairroSeguro = pub.bairro && String(pub.bairro).trim()
      ? String(pub.bairro).trim()
      : extractBairroFromEndereco(pub.endereco);
    sanitized.bairro = bairroSeguro;
    sanitized.endereco = null;
    if (pub.latitude !== undefined && pub.latitude !== null) {
      sanitized.latitude = Math.round(parseFloat(pub.latitude) * 100) / 100;
    }
    if (pub.longitude !== undefined && pub.longitude !== null) {
      sanitized.longitude = Math.round(parseFloat(pub.longitude) * 100) / 100;
    }
  }

  return sanitized;
}

let tablesEnsured = false;
async function ensureTables(): Promise<void> {
  if (tablesEnsured) return;
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS contatos_desbloqueados (
        id SERIAL PRIMARY KEY,
        id_usuario INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        id_publicacao INT NOT NULL REFERENCES publicacoes(id) ON DELETE CASCADE,
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        CONSTRAINT uq_contato_desbloqueado UNIQUE (id_usuario, id_publicacao)
      );
      CREATE INDEX IF NOT EXISTS idx_contatos_desbloqueados ON contatos_desbloqueados(id_usuario, id_publicacao);
      INSERT INTO categorias (chave, nome, descricao, cor_badge, icone)
      VALUES ('SOLICITACAO', 'Pedidos de Moradores', 'Solicitações de serviços, reparos e orçamentos feitas por cidadãos', '#8B5CF6', 'hand')
      ON CONFLICT (chave) DO NOTHING;

      ALTER TABLE publicacoes 
        ADD COLUMN IF NOT EXISTS urgencia VARCHAR(50) DEFAULT 'SEMANA',
        ADD COLUMN IF NOT EXISTS faixa_orcamento VARCHAR(100) DEFAULT 'A combinar',
        ADD COLUMN IF NOT EXISTS preferencia_contato VARCHAR(50) DEFAULT 'CHAT',
        ADD COLUMN IF NOT EXISTS limite_propostas INT DEFAULT 3,
        ADD COLUMN IF NOT EXISTS status_servico VARCHAR(50) DEFAULT 'ABERTO';

      ALTER TABLE usuarios
        ADD COLUMN IF NOT EXISTS verificado BOOLEAN DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS servicos_concluidos INT DEFAULT 0,
        ADD COLUMN IF NOT EXISTS nota_media NUMERIC(3, 2) DEFAULT 5.00,
        ADD COLUMN IF NOT EXISTS total_avaliacoes INT DEFAULT 0;

      CREATE TABLE IF NOT EXISTS propostas_orcamento (
        id SERIAL PRIMARY KEY,
        id_publicacao INT NOT NULL REFERENCES publicacoes(id) ON DELETE CASCADE,
        id_prestador INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        valor NUMERIC(10, 2) NOT NULL,
        prazo_estimado VARCHAR(100) NOT NULL,
        descricao TEXT NOT NULL,
        status VARCHAR(50) DEFAULT 'PENDENTE',
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_propostas_publicacao ON propostas_orcamento(id_publicacao);
      CREATE INDEX IF NOT EXISTS idx_propostas_prestador ON propostas_orcamento(id_prestador);

      CREATE TABLE IF NOT EXISTS avaliacoes_prestador (
        id SERIAL PRIMARY KEY,
        id_publicacao INT REFERENCES publicacoes(id) ON DELETE SET NULL,
        id_avaliador INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        id_prestador INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        nota INT NOT NULL CHECK (nota >= 1 AND nota <= 5),
        comentario TEXT,
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_avaliacoes_prestador ON avaliacoes_prestador(id_prestador);
    `);
    tablesEnsured = true;
  } catch (e) {
    console.warn('ensureTables warning:', e);
  }
}

export class PublicationController {
  /**
   * Feed Georreferenciado:
   * Calcula distância real em KM, filtra por raio do cidadão, categorias ativas e vigência
   */
  static async listFeed(req: AuthRequest, res: Response): Promise<void> {
    try {
      await ensureTables();
      // Coordenadas de referência (do usuário logado ou passadas via query)
      let lat = req.query.lat ? parseFloat(req.query.lat as string) : (req.user?.latitude || -16.6799);
      let lon = req.query.lon ? parseFloat(req.query.lon as string) : (req.user?.longitude || -49.2550);
      let raio = req.query.raio ? parseFloat(req.query.raio as string) : (req.user?.raio_alcance_km || 10.0);

      // Validação defensiva contra NaN
      if (isNaN(lat)) lat = -16.6799;
      if (isNaN(lon)) lon = -49.2550;
      if (isNaN(raio) || raio <= 0) raio = 10.0;

      const categoria = req.query.categoria as string;
      const busca = req.query.busca as string;

      // Montar condições
      const conditions: string[] = [
        `p.status = 'APROVADO'`,
        `p.data_fim >= NOW()`
      ];
      const params: any[] = [lat, lon, raio];
      let pIndex = 4;

      if (categoria && categoria !== 'TODAS') {
        const catFilter = categoria === 'NINJA_MURAL' ? 'SOLICITACAO' : categoria;
        conditions.push(`p.categoria_chave = $${pIndex}`);
        params.push(catFilter);
        pIndex++;
      }

      if (busca) {
        conditions.push(`(p.titulo ILIKE $${pIndex} OR p.descricao ILIKE $${pIndex} OR p.endereco ILIKE $${pIndex})`);
        params.push(`%${busca}%`);
        pIndex++;
      }

      let unlockSelectExpr = 'FALSE';
      if (req.user) {
        const userIdParam = pIndex++;
        const isAdminParam = pIndex++;
        params.push(req.user.id, req.user.tipo === 'ADMIN');
        unlockSelectExpr = `($${isAdminParam}::boolean OR p.id_autor = $${userIdParam} OR EXISTS (SELECT 1 FROM contatos_desbloqueados cd WHERE cd.id_usuario = $${userIdParam} AND cd.id_publicacao = p.id))`;
      }

      const sql = `
        SELECT 
          p.id, p.titulo, p.descricao, p.categoria_chave,
          c.nome AS categoria_nome, c.cor_badge, c.icone AS categoria_icone,
          p.endereco, p.bairro, p.cidade, p.estado,
          p.latitude, p.longitude,
          p.data_inicio, p.data_fim,
          p.contato_telefone, p.contato_whatsapp, p.contato_email,
          p.imagem_url, p.status, p.destaque, p.destaque_ate, p.editado_em, p.criado_em,
          p.id_autor,
          p.urgencia, p.faixa_orcamento, p.preferencia_contato, p.limite_propostas, p.status_servico,
          u.nome AS autor_nome, u.tipo AS autor_tipo,
          u.verificado AS autor_verificado, u.servicos_concluidos AS autor_servicos_concluidos,
          u.nota_media AS autor_nota_media, u.total_avaliacoes AS autor_total_avaliacoes,
          (SELECT COUNT(*)::int FROM contatos_desbloqueados cd WHERE cd.id_publicacao = p.id) AS total_desbloqueios,
          (SELECT COUNT(*)::int FROM propostas_orcamento po WHERE po.id_publicacao = p.id) AS total_propostas,
          calcular_distancia_km(p.latitude, p.longitude, $1, $2) AS distancia_km,
          ${unlockSelectExpr} AS contato_desbloqueado
        FROM publicacoes p
        JOIN categorias c ON p.categoria_chave = c.chave
        JOIN usuarios u ON p.id_autor = u.id
        WHERE ${conditions.join(' AND ')}
          AND calcular_distancia_km(p.latitude, p.longitude, $1, $2) <= $3
        ORDER BY 
          (CASE WHEN p.destaque = TRUE AND (p.destaque_ate IS NULL OR p.destaque_ate >= NOW()) THEN 1 ELSE 0 END) DESC,
          distancia_km ASC, 
          p.criado_em DESC;
      `;

      const result = await query(sql, params);
      const publicacoes = result.rows.map(row =>
        sanitizePublicationPrivacy(row, Boolean(row.contato_desbloqueado))
      );

      res.json({
        parametros: {
          latitude: lat,
          longitude: lon,
          raioKm: raio,
          categoria: categoria || 'TODAS',
          totalEncontrado: result.rowCount
        },
        publicacoes
      });
    } catch (error: any) {
      console.error('Erro ao listar feed:', error);
      res.status(500).json({ error: 'Erro interno ao carregar feed por proximidade.' });
    }
  }

  /**
   * Detalhes de uma publicação específica
   */
  static async getById(req: AuthRequest, res: Response): Promise<void> {
    try {
      await ensureTables();
      const id = parseInt(String(req.params.id), 10);
      if (isNaN(id)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }
      let lat = req.query.lat ? parseFloat(req.query.lat as string) : (req.user?.latitude || -16.6799);
      let lon = req.query.lon ? parseFloat(req.query.lon as string) : (req.user?.longitude || -49.2550);
      if (isNaN(lat)) lat = -16.6799;
      if (isNaN(lon)) lon = -49.2550;

      const result = await query(`
        SELECT 
          p.*,
          c.nome AS categoria_nome, c.cor_badge, c.icone AS categoria_icone,
          u.nome AS autor_nome, u.email AS autor_email, u.telefone AS autor_telefone,
          u.verificado AS autor_verificado, u.servicos_concluidos AS autor_servicos_concluidos,
          u.nota_media AS autor_nota_media, u.total_avaliacoes AS autor_total_avaliacoes,
          (SELECT COUNT(*)::int FROM contatos_desbloqueados cd WHERE cd.id_publicacao = p.id) AS total_desbloqueios,
          (SELECT COUNT(*)::int FROM propostas_orcamento po WHERE po.id_publicacao = p.id) AS total_propostas,
          calcular_distancia_km(p.latitude, p.longitude, $2, $3) AS distancia_km
        FROM publicacoes p
        JOIN categorias c ON p.categoria_chave = c.chave
        JOIN usuarios u ON p.id_autor = u.id
        WHERE p.id = $1;
      `, [id, lat, lon]);

      if (result.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = result.rows[0];

      // Checar se o usuário atual favoritou e se desbloqueou contato
      let favoritado = false;
      let contatoDesbloqueado = false;
      let propostas: any[] = [];
      let avaliacaoExistente: any = null;

      if (req.user) {
        const favRes = await query(
          'SELECT 1 FROM favoritos WHERE id_usuario = $1 AND id_publicacao = $2',
          [req.user.id, id]
        );
        favoritado = favRes.rowCount !== null && favRes.rowCount > 0;

        const isAuthor = pub.id_autor === req.user.id;
        const isAdmin = req.user.tipo === 'ADMIN';
        if (isAuthor || isAdmin) {
          contatoDesbloqueado = true;
          // Autor e admin visualizam todas as propostas formais recebidas
          const propRes = await query(`
            SELECT 
              po.*,
              u.nome AS prestador_nome, u.telefone AS prestador_telefone,
              u.nota_media AS prestador_nota, u.servicos_concluidos AS prestador_servicos,
              u.verificado AS prestador_verificado
            FROM propostas_orcamento po
            JOIN usuarios u ON po.id_prestador = u.id
            WHERE po.id_publicacao = $1
            ORDER BY po.criado_em DESC
          `, [id]);
          propostas = propRes.rows;

          const avalRes = await query(`
            SELECT * FROM avaliacoes_prestador 
            WHERE id_publicacao = $1 AND id_avaliador = $2
          `, [id, req.user.id]);
          avaliacaoExistente = avalRes.rows[0] || null;
        } else {
          const unlockRes = await query(
            'SELECT 1 FROM contatos_desbloqueados WHERE id_usuario = $1 AND id_publicacao = $2',
            [req.user.id, id]
          );
          contatoDesbloqueado = unlockRes.rowCount !== null && unlockRes.rowCount > 0;

          // Prestador visualiza a própria proposta enviada (se houver)
          const propRes = await query(`
            SELECT 
              po.*,
              u.nome AS prestador_nome, u.telefone AS prestador_telefone,
              u.nota_media AS prestador_nota, u.servicos_concluidos AS prestador_servicos,
              u.verificado AS prestador_verificado
            FROM propostas_orcamento po
            JOIN usuarios u ON po.id_prestador = u.id
            WHERE po.id_publicacao = $1 AND po.id_prestador = $2
          `, [id, req.user.id]);
          propostas = propRes.rows;
        }
      }

      pub.contato_desbloqueado = contatoDesbloqueado;
      const sanitizedPub = sanitizePublicationPrivacy(pub, contatoDesbloqueado);

      res.json({
        publicacao: sanitizedPub,
        favoritado,
        contatoDesbloqueado,
        propostas,
        avaliacaoExistente
      });
    } catch (error: any) {
      console.error('Erro ao buscar publicação:', error);
      res.status(500).json({ error: 'Erro interno ao buscar publicação.' });
    }
  }

  /**
   * Cadastro de nova publicação (Organização ou Administrador)
   */
  static async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const {
        titulo,
        descricao,
        categoria_chave,
        endereco,
        bairro,
        cidade = 'Goiânia',
        estado = 'GO',
        latitude,
        longitude,
        data_inicio,
        data_fim,
        contato_telefone,
        contato_whatsapp,
        contato_email,
        imagem_url,
        impulsionar,
        urgencia = 'SEMANA',
        faixa_orcamento = 'A combinar',
        preferencia_contato = 'CHAT',
        limite_propostas = 3
      } = req.body;

      if (!titulo || !descricao || !categoria_chave || !endereco || latitude === undefined || longitude === undefined || !data_inicio || !data_fim) {
        res.status(400).json({ error: 'Preencha todos os campos obrigatórios (título, descrição, categoria, endereço, coordenadas e período de vigência).' });
        return;
      }

      const latNum = parseFloat(latitude);
      const lonNum = parseFloat(longitude);
      if (isNaN(latNum) || isNaN(lonNum)) {
        res.status(400).json({ error: 'Coordenadas geográficas informadas são inválidas.' });
        return;
      }

      const querImpulsionar = impulsionar === true || impulsionar === 'true';
      const custoTokens = 15.00;
      const statusInicial = req.user.tipo === 'ADMIN' ? 'APROVADO' : 'PENDENTE';
      const userId = req.user.id;

      const { novaPub, novoSaldoUsuario } = await withTransaction(async (client) => {
        let saldoAtualizado: number | null = null;

        if (querImpulsionar) {
          const debitRes = await client.query(`
            UPDATE usuarios
            SET saldo_cash = saldo_cash - $1, atualizado_em = NOW()
            WHERE id = $2 AND COALESCE(saldo_cash, 0) >= $1
            RETURNING saldo_cash;
          `, [custoTokens, userId]);

          if (debitRes.rowCount === 0) {
            const userRes = await client.query('SELECT saldo_cash FROM usuarios WHERE id = $1', [userId]);
            const saldoAtual = parseFloat(userRes.rows[0]?.saldo_cash || '0');
            const err: any = new Error(`Saldo insuficiente de Tokens. Você possui ${saldoAtual.toFixed(2)} Tokens e são necessários ${custoTokens.toFixed(2)} Tokens para impulsionar sua publicação. Faça uma recarga!`);
            err.status = 400;
            err.saldoAtual = saldoAtual;
            err.custoTokens = custoTokens;
            throw err;
          }

          saldoAtualizado = parseFloat(debitRes.rows[0].saldo_cash);
          await client.query(`
            INSERT INTO transacoes_cash (id_usuario, tipo, valor, descricao)
            VALUES ($1, 'DESTAQUE_POST', $2, $3)
          `, [
            userId,
            -custoTokens,
            `Impulsionamento de publicação no ato do cadastro (-${custoTokens.toFixed(2)} Tokens)`
          ]);
        }

        const insertRes = await client.query(`
          INSERT INTO publicacoes (
            titulo, descricao, categoria_chave, endereco, bairro, cidade, estado,
            latitude, longitude, data_inicio, data_fim, contato_telefone,
            contato_whatsapp, contato_email, imagem_url, status, id_autor,
            destaque, destaque_ate, urgencia, faixa_orcamento, preferencia_contato, limite_propostas, status_servico
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, 'ABERTO')
          RETURNING *;
        `, [
          titulo,
          descricao,
          categoria_chave,
          endereco,
          bairro || '',
          cidade,
          estado,
          latNum,
          lonNum,
          new Date(data_inicio),
          new Date(data_fim),
          contato_telefone || null,
          contato_whatsapp || null,
          contato_email || null,
          imagem_url || null,
          statusInicial,
          userId,
          querImpulsionar,
          querImpulsionar ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) : null,
          urgencia,
          faixa_orcamento,
          preferencia_contato,
          parseInt(String(limite_propostas), 10) || 3
        ]);

        return { novaPub: insertRes.rows[0], novoSaldoUsuario: saldoAtualizado };
      });

      // Se for aprovado imediatamente, aciona disparo de notificações geoespaciais com filtro anti-spam
      let resultadoNotificacoes = null;
      if (statusInicial === 'APROVADO') {
        resultadoNotificacoes = await GeoService.dispararNotificacoesPorProximidade(novaPub.id);
      }

      res.status(201).json({
        message: statusInicial === 'PENDENTE'
          ? (querImpulsionar
              ? 'Publicação enviada com impulsionamento reservado! Após moderação, ela ficará no topo do feed com selo dourado.'
              : 'Publicação enviada com sucesso! Ela passará pela moderação prévia antes de ser disponibilizada aos cidadãos.')
          : (querImpulsionar
              ? '🎉 Publicação criada e impulsionada no topo do feed com sucesso!'
              : 'Publicação criada e aprovada imediatamente!'),
        publicacao: novaPub,
        notificacoesDisparadas: resultadoNotificacoes,
        novoSaldo: novoSaldoUsuario
      });
    } catch (error: any) {
      if (error.status === 400 && error.saldoAtual !== undefined) {
        res.status(400).json({
          error: error.message,
          saldoAtual: error.saldoAtual,
          custoTokens: error.custoTokens
        });
        return;
      }
      console.error('Erro ao criar publicação:', error);
      res.status(500).json({ error: 'Erro interno ao cadastrar aviso/publicação.' });
    }
  }

  /**
   * Favoritar ou Desfavoritar publicação
   */
  static async toggleFavorite(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const idPub = parseInt(String(req.params.id), 10);
      if (isNaN(idPub)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }

      const checkFav = await query(
        'SELECT 1 FROM favoritos WHERE id_usuario = $1 AND id_publicacao = $2',
        [req.user.id, idPub]
      );

      if (checkFav.rowCount && checkFav.rowCount > 0) {
        await query('DELETE FROM favoritos WHERE id_usuario = $1 AND id_publicacao = $2', [req.user.id, idPub]);
        res.json({ message: 'Removido dos favoritos com sucesso.', favoritado: false });
      } else {
        await query('INSERT INTO favoritos (id_usuario, id_publicacao) VALUES ($1, $2)', [req.user.id, idPub]);
        res.json({ message: 'Adicionado aos favoritos com sucesso!', favoritado: true });
      }
    } catch (error: any) {
      console.error('Erro ao favoritar:', error);
      res.status(500).json({ error: 'Erro interno.' });
    }
  }

  /**
   * Listar favoritos do cidadão
   */
  static async listFavorites(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const lat = req.user.latitude || -16.6799;
      const lon = req.user.longitude || -49.2550;
      const isAdmin = req.user.tipo === 'ADMIN';

      const result = await query(`
        SELECT 
          p.*,
          c.nome AS categoria_nome, c.cor_badge, c.icone AS categoria_icone,
          u.nome AS autor_nome, u.tipo AS autor_tipo,
          u.verificado AS autor_verificado, u.servicos_concluidos AS autor_servicos_concluidos,
          u.nota_media AS autor_nota_media, u.total_avaliacoes AS autor_total_avaliacoes,
          (SELECT COUNT(*)::int FROM contatos_desbloqueados cd WHERE cd.id_publicacao = p.id) AS total_desbloqueios,
          (SELECT COUNT(*)::int FROM propostas_orcamento po WHERE po.id_publicacao = p.id) AS total_propostas,
          calcular_distancia_km(p.latitude, p.longitude, $2, $3) AS distancia_km,
          ($4::boolean OR p.id_autor = $1 OR EXISTS (SELECT 1 FROM contatos_desbloqueados cd WHERE cd.id_usuario = $1 AND cd.id_publicacao = p.id)) AS contato_desbloqueado
        FROM favoritos f
        JOIN publicacoes p ON f.id_publicacao = p.id
        JOIN categorias c ON p.categoria_chave = c.chave
        JOIN usuarios u ON p.id_autor = u.id
        WHERE f.id_usuario = $1
        ORDER BY f.criado_em DESC;
      `, [req.user.id, lat, lon, isAdmin]);

      const favoritos = result.rows.map(row =>
        sanitizePublicationPrivacy(row, Boolean(row.contato_desbloqueado))
      );

      res.json({ favoritos });
    } catch (error: any) {
      console.error('Erro ao listar favoritos:', error);
      res.status(500).json({ error: 'Erro interno.' });
    }
  }

  /**
   * Denunciar publicação comunitária
   */
  static async report(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const idPub = parseInt(String(req.params.id), 10);
      if (isNaN(idPub)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }
      const { motivo } = req.body;

      if (!motivo || motivo.trim().length < 5) {
        res.status(400).json({ error: 'Por favor, informe um motivo detalhado para a denúncia (mínimo de 5 caracteres).' });
        return;
      }

      await query(
        `INSERT INTO denuncias (id_publicacao, id_usuario, motivo) VALUES ($1, $2, $3)`,
        [idPub, req.user.id, motivo.trim()]
      );

      res.status(201).json({
        message: 'Denúncia registrada com sucesso. Nossa equipe de moderadores avaliará o conteúdo para zelar pela qualidade da comunidade.'
      });
    } catch (error: any) {
      console.error('Erro ao registrar denúncia:', error);
      res.status(500).json({ error: 'Erro interno ao registrar denúncia.' });
    }
  }

  /**
   * Listar categorias disponíveis
   */
  static async listCategories(_req: Request, res: Response): Promise<void> {
    try {
      const result = await query('SELECT * FROM categorias ORDER BY id ASC');
      res.json({ categorias: result.rows });
    } catch (error: any) {
      res.status(500).json({ error: 'Erro ao listar categorias.' });
    }
  }

  /**
   * Atualizar publicação existente
   * - Administrador pode editar qualquer publicação diretamente.
   * - Cidadão ou Organização podem editar suas próprias publicações,
   *   mas a edição redefine automaticamente o status para 'PENDENTE' e registra editado_em = NOW(),
   *   exigindo reaprovação de um Administrador antes de reaparecer no feed público.
   */
  static async update(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const id = parseInt(String(req.params.id), 10);
      if (isNaN(id)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }

      const checkRes = await query('SELECT * FROM publicacoes WHERE id = $1', [id]);
      if (checkRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = checkRes.rows[0];
      const isAdmin = req.user.tipo === 'ADMIN';
      const isAuthor = pub.id_autor === req.user.id;

      if (!isAdmin && !isAuthor) {
        res.status(403).json({ error: 'Você não tem permissão para editar esta publicação.' });
        return;
      }

      const {
        titulo,
        descricao,
        categoria_chave,
        endereco,
        bairro,
        cidade,
        estado,
        latitude,
        longitude,
        data_inicio,
        data_fim,
        contato_telefone,
        contato_whatsapp,
        contato_email,
        imagem_url,
        status: statusDesejado
      } = req.body;

      // Se for não-admin, volta obrigatoriamente para PENDENTE para moderação reaprovar
      const novoStatus = isAdmin ? (statusDesejado || pub.status) : 'PENDENTE';
      const novoMotivoReprovacao = isAdmin ? pub.motivo_reprovacao : null;

      const updateRes = await query(`
        UPDATE publicacoes
        SET
          titulo = COALESCE($1, titulo),
          descricao = COALESCE($2, descricao),
          categoria_chave = COALESCE($3, categoria_chave),
          endereco = COALESCE($4, endereco),
          bairro = COALESCE($5, bairro),
          cidade = COALESCE($6, cidade),
          estado = COALESCE($7, estado),
          latitude = COALESCE($8, latitude),
          longitude = COALESCE($9, longitude),
          data_inicio = COALESCE($10, data_inicio),
          data_fim = COALESCE($11, data_fim),
          contato_telefone = COALESCE($12, contato_telefone),
          contato_whatsapp = COALESCE($13, contato_whatsapp),
          contato_email = COALESCE($14, contato_email),
          imagem_url = COALESCE($15, imagem_url),
          status = $16,
          motivo_reprovacao = $17,
          editado_em = NOW(),
          atualizado_em = NOW()
        WHERE id = $18
        RETURNING *;
      `, [
        titulo || null,
        descricao || null,
        categoria_chave || null,
        endereco || null,
        bairro !== undefined ? bairro : null,
        cidade || null,
        estado || null,
        latitude !== undefined && latitude !== null && latitude !== '' && !isNaN(parseFloat(latitude)) ? parseFloat(latitude) : null,
        longitude !== undefined && longitude !== null && longitude !== '' && !isNaN(parseFloat(longitude)) ? parseFloat(longitude) : null,
        data_inicio ? new Date(data_inicio) : null,
        data_fim ? new Date(data_fim) : null,
        contato_telefone !== undefined ? contato_telefone : null,
        contato_whatsapp !== undefined ? contato_whatsapp : null,
        contato_email !== undefined ? contato_email : null,
        imagem_url !== undefined ? imagem_url : null,
        novoStatus,
        novoMotivoReprovacao,
        id
      ]);

      const updated = updateRes.rows[0];

      res.json({
        message: isAdmin
          ? 'Publicação atualizada com sucesso pelo Administrador!'
          : 'Publicação editada com sucesso! Como você realizou alterações, ela foi reenviada para a moderação e aguarda reaprovação do administrador antes de reaparecer no feed.',
        publicacao: updated,
        reanaliseNecessaria: !isAdmin
      });
    } catch (error: any) {
      console.error('Erro ao atualizar publicação:', error);
      res.status(500).json({ error: 'Erro interno ao atualizar publicação.' });
    }
  }

  /**
   * Excluir publicação
   * - Administrador pode excluir qualquer publicação.
   * - Autor pode excluir sua própria publicação.
   */
  static async delete(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const id = parseInt(String(req.params.id), 10);
      if (isNaN(id)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }

      const checkRes = await query('SELECT * FROM publicacoes WHERE id = $1', [id]);
      if (checkRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = checkRes.rows[0];
      const isAdmin = req.user.tipo === 'ADMIN';
      const isAuthor = pub.id_autor === req.user.id;

      if (!isAdmin && !isAuthor) {
        res.status(403).json({ error: 'Você não tem permissão para excluir esta publicação.' });
        return;
      }

      await query('DELETE FROM publicacoes WHERE id = $1', [id]);

      res.json({
        message: isAdmin
          ? 'Publicação excluída em definitivo pelo Administrador.'
          : 'Sua publicação foi removida com sucesso da plataforma.'
      });
    } catch (error: any) {
      console.error('Erro ao excluir publicação:', error);
      res.status(500).json({ error: 'Erro interno ao excluir publicação.' });
    }
  }

  /**
   * Destacar publicação usando Tokens (Impulsionamento no topo do feed)
   * Custa 15 Tokens por 7 dias de destaque.
   */
  static async destacar(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const id = parseInt(String(req.params.id), 10);
      if (isNaN(id)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }

      const checkRes = await query('SELECT * FROM publicacoes WHERE id = $1', [id]);
      if (checkRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = checkRes.rows[0];
      const isOwner = pub.id_autor === req.user.id;
      const isAdmin = req.user.tipo === 'ADMIN';

      if (!isOwner && !isAdmin) {
        res.status(403).json({ error: 'Apenas o proprietário (autor) desta publicação pode impulsioná-la ou destacá-la no topo do feed.' });
        return;
      }

      const hoje = new Date();
      const jaDestacado = pub.destaque === true && (!pub.destaque_ate || new Date(pub.destaque_ate) > hoje);
      if (jaDestacado) {
        res.status(400).json({ error: 'Esta publicação já está em destaque no topo do feed com o selo dourado!' });
        return;
      }

      const custoTokens = 15.00;
      const userId = req.user.id;

      const { pubAtualizada, novoSaldo } = await withTransaction(async (client) => {
        const lockPubRes = await client.query('SELECT * FROM publicacoes WHERE id = $1 FOR UPDATE', [id]);
        if (lockPubRes.rowCount === 0) {
          const err: any = new Error('Publicação não encontrada.');
          err.status = 404;
          throw err;
        }
        const lockedPub = lockPubRes.rows[0];
        const jaDestacadoLock = lockedPub.destaque === true && (!lockedPub.destaque_ate || new Date(lockedPub.destaque_ate) > new Date());
        if (jaDestacadoLock) {
          const err: any = new Error('Esta publicação já está em destaque no topo do feed com o selo dourado!');
          err.status = 400;
          throw err;
        }

        const debitRes = await client.query(`
          UPDATE usuarios
          SET saldo_cash = saldo_cash - $1, atualizado_em = NOW()
          WHERE id = $2 AND COALESCE(saldo_cash, 0) >= $1
          RETURNING saldo_cash;
        `, [custoTokens, userId]);

        if (debitRes.rowCount === 0) {
          const userRes = await client.query('SELECT saldo_cash FROM usuarios WHERE id = $1', [userId]);
          const saldoAtual = parseFloat(userRes.rows[0]?.saldo_cash || '0');
          const err: any = new Error(`Saldo insuficiente de Tokens. Você possui ${saldoAtual.toFixed(2)} Tokens e são necessários ${custoTokens.toFixed(2)} Tokens para destacar esta publicação por 7 dias.`);
          err.status = 400;
          err.saldoAtual = saldoAtual;
          err.custoTokens = custoTokens;
          throw err;
        }

        const saldoRestante = parseFloat(debitRes.rows[0].saldo_cash);

        await client.query(`
          INSERT INTO transacoes_cash (id_usuario, tipo, valor, descricao)
          VALUES ($1, 'DESTAQUE_POST', $2, $3)
        `, [
          userId,
          -custoTokens,
          `Destaque da publicação #${pub.id} ("${pub.titulo.substring(0, 30)}...") no topo do feed por 7 dias`
        ]);

        const pubUpdate = await client.query(`
          UPDATE publicacoes
          SET 
            destaque = TRUE,
            destaque_ate = NOW() + INTERVAL '7 days',
            atualizado_em = NOW()
          WHERE id = $1
          RETURNING *;
        `, [id]);

        return { pubAtualizada: pubUpdate.rows[0], novoSaldo: saldoRestante };
      });

      // Notificar todos os clientes conectados via WebSocket para atualizar o feed
      SocketService.transmitirGlobal('atualizar_feed', {
        acao: 'destaque',
        idPublicacao: id,
        titulo: pub.titulo
      });

      res.json({
        message: `🎉 Publicação destacada com sucesso! Foram descontados ${custoTokens.toFixed(2)} Tokens do seu saldo. Novo saldo: ${novoSaldo.toFixed(2)} Tokens.`,
        publicacao: pubAtualizada,
        custoTokens,
        novoSaldo
      });
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({
          error: error.message,
          ...(error.saldoAtual !== undefined ? { saldoAtual: error.saldoAtual, custoTokens: error.custoTokens } : {})
        });
        return;
      }
      console.error('Erro ao destacar publicação:', error);
      res.status(500).json({ error: 'Erro interno ao impulsionar publicação com tokens.' });
    }
  }

  /**
   * Desbloqueio de contato e chat direto com 5 Tokens
   */
  static async desbloquearContato(req: AuthRequest, res: Response): Promise<void> {
    try {
      await ensureTables();
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const pubId = parseInt(String(req.params.id), 10);
      if (isNaN(pubId)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }

      const checkRes = await query('SELECT * FROM publicacoes WHERE id = $1', [pubId]);
      if (checkRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = checkRes.rows[0];
      const isAuthor = pub.id_autor === req.user.id;
      const isAdmin = req.user.tipo === 'ADMIN';

      // Se for autor ou admin, o acesso já é livre
      if (isAuthor || isAdmin) {
        const userRes = await query('SELECT saldo_cash FROM usuarios WHERE id = $1', [req.user.id]);
        res.json({
          message: isAuthor ? 'Você é o próprio autor desta publicação.' : 'Acesso de administrador liberado.',
          contatoDesbloqueado: true,
          endereco: pub.endereco,
          bairro: pub.bairro,
          latitude: pub.latitude,
          longitude: pub.longitude,
          contato_telefone: pub.contato_telefone,
          contato_whatsapp: pub.contato_whatsapp,
          novoSaldo: parseFloat(userRes.rows[0]?.saldo_cash || '0')
        });
        return;
      }

      // Verificar se já desbloqueou anteriormente
      const existingRes = await query(
        'SELECT 1 FROM contatos_desbloqueados WHERE id_usuario = $1 AND id_publicacao = $2',
        [req.user.id, pubId]
      );
      if (existingRes.rowCount && existingRes.rowCount > 0) {
        const userRes = await query('SELECT saldo_cash FROM usuarios WHERE id = $1', [req.user.id]);
        res.json({
          message: 'Contato já liberado anteriormente nesta conta.',
          contatoDesbloqueado: true,
          endereco: pub.endereco,
          bairro: pub.bairro,
          latitude: pub.latitude,
          longitude: pub.longitude,
          contato_telefone: pub.contato_telefone,
          contato_whatsapp: pub.contato_whatsapp,
          novoSaldo: parseFloat(userRes.rows[0]?.saldo_cash || '0')
        });
        return;
      }

      const custoTokens = 5.00;
      const userId = req.user.id;

      const novoSaldo = await withTransaction(async (client) => {
        // Lock na publicação para garantir consistência da regra dos 3 prestadores
        await client.query('SELECT id FROM publicacoes WHERE id = $1 FOR UPDATE', [pubId]);

        const alreadyUnlocked = await client.query(
          'SELECT 1 FROM contatos_desbloqueados WHERE id_usuario = $1 AND id_publicacao = $2',
          [userId, pubId]
        );
        if (alreadyUnlocked.rowCount && alreadyUnlocked.rowCount > 0) {
          const uRes = await client.query('SELECT saldo_cash FROM usuarios WHERE id = $1', [userId]);
          return parseFloat(uRes.rows[0]?.saldo_cash || '0');
        }

        if (pub.categoria_chave === 'SOLICITACAO') {
          const countRes = await client.query(
            'SELECT COUNT(*)::int AS total FROM contatos_desbloqueados WHERE id_publicacao = $1',
            [pubId]
          );
          const totalUnlocks = countRes.rows[0]?.total || 0;
          const maxVagas = pub.limite_propostas || 3;
          if (totalUnlocks >= maxVagas) {
            const err: any = new Error(`Limite de ${maxVagas} prestadores concorrentes atingido para este pedido de morador (Regra dos 3 Prestadores do PontoCom). As vagas para envio de orçamento foram esgotadas.`);
            err.status = 400;
            err.limiteAtingido = true;
            err.totalUnlocks = totalUnlocks;
            err.maxVagas = maxVagas;
            throw err;
          }
        }

        const debitRes = await client.query(`
          UPDATE usuarios
          SET saldo_cash = saldo_cash - $1, atualizado_em = NOW()
          WHERE id = $2 AND COALESCE(saldo_cash, 0) >= $1
          RETURNING saldo_cash;
        `, [custoTokens, userId]);

        if (debitRes.rowCount === 0) {
          const userRes = await client.query('SELECT saldo_cash FROM usuarios WHERE id = $1', [userId]);
          const saldoAtual = parseFloat(userRes.rows[0]?.saldo_cash || '0');
          const err: any = new Error(`Saldo insuficiente de Tokens. Você possui ${saldoAtual.toFixed(2)} Tokens e são necessários ${custoTokens.toFixed(2)} Tokens para liberar o contato e chat direto. Faça uma recarga rápida!`);
          err.status = 400;
          err.saldoAtual = saldoAtual;
          err.custoTokens = custoTokens;
          throw err;
        }

        const saldoRestante = parseFloat(debitRes.rows[0].saldo_cash);

        await client.query(`
          INSERT INTO transacoes_cash (id_usuario, tipo, valor, descricao)
          VALUES ($1, 'DESBLOQUEIO_CONTATO', $2, $3)
        `, [
          userId,
          -custoTokens,
          `Desbloqueio de contato/chat da publicação #${pub.id} ("${pub.titulo.substring(0, 30)}...") (-5.00 Tokens)`
        ]);

        await client.query(`
          INSERT INTO contatos_desbloqueados (id_usuario, id_publicacao)
          VALUES ($1, $2)
          ON CONFLICT (id_usuario, id_publicacao) DO NOTHING;
        `, [userId, pubId]);

        return saldoRestante;
      });

      res.json({
        message: '🎉 Endereço, rota e contato liberados com sucesso (-5 Tokens)!',
        contatoDesbloqueado: true,
        endereco: pub.endereco,
        bairro: pub.bairro,
        latitude: pub.latitude,
        longitude: pub.longitude,
        contato_telefone: pub.contato_telefone,
        contato_whatsapp: pub.contato_whatsapp,
        novoSaldo
      });
    } catch (error: any) {
      if (error.status) {
        res.status(error.status).json({
          error: error.message,
          ...(error.limiteAtingido ? { limiteAtingido: true, totalUnlocks: error.totalUnlocks, maxVagas: error.maxVagas } : {}),
          ...(error.saldoAtual !== undefined ? { saldoAtual: error.saldoAtual, custoTokens: error.custoTokens } : {})
        });
        return;
      }
      console.error('Erro ao desbloquear contato:', error);
      res.status(500).json({ error: 'Erro interno ao desbloquear contato com tokens.' });
    }
  }

  /**
   * Enviar Proposta Formal de Orçamento (PontoCom)
   */
  static async enviarProposta(req: AuthRequest, res: Response): Promise<void> {
    try {
      await ensureTables();
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const pubId = parseInt(String(req.params.id), 10);
      if (isNaN(pubId)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }
      const { valor, prazo_estimado, descricao } = req.body;

      if (!valor || !prazo_estimado || !descricao) {
        res.status(400).json({ error: 'Informe valor (R$), prazo estimado e descrição detalhada da proposta.' });
        return;
      }

      const numValor = parseFloat(valor);
      if (isNaN(numValor) || numValor <= 0) {
        res.status(400).json({ error: 'Valor da proposta inválido.' });
        return;
      }

      const pubRes = await query('SELECT * FROM publicacoes WHERE id = $1', [pubId]);
      if (pubRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = pubRes.rows[0];
      if (pub.status_servico === 'CONCLUIDO') {
        res.status(400).json({ error: 'Este pedido já foi concluído e não aceita novas propostas.' });
        return;
      }

      // O prestador precisa ter desbloqueado o contato previamente (ou ser admin/autor)
      const isAuthor = pub.id_autor === req.user.id;
      const isAdmin = req.user.tipo === 'ADMIN';

      if (!isAuthor && !isAdmin) {
        const unlockRes = await query(
          'SELECT 1 FROM contatos_desbloqueados WHERE id_usuario = $1 AND id_publicacao = $2',
          [req.user.id, pubId]
        );
        if (unlockRes.rowCount === 0) {
          res.status(403).json({ error: 'Você precisa liberar o contato com 5 Tokens antes de enviar um orçamento formal.' });
          return;
        }
      }

      // Inserir ou atualizar proposta
      const propExistente = await query(
        'SELECT id FROM propostas_orcamento WHERE id_publicacao = $1 AND id_prestador = $2',
        [pubId, req.user.id]
      );

      let proposta;
      if (propExistente.rowCount && propExistente.rowCount > 0) {
        const updateRes = await query(`
          UPDATE propostas_orcamento
          SET valor = $1, prazo_estimado = $2, descricao = $3, status = 'PENDENTE'
          WHERE id = $4
          RETURNING *;
        `, [numValor, prazo_estimado, descricao, propExistente.rows[0].id]);
        proposta = updateRes.rows[0];
      } else {
        const insertRes = await query(`
          INSERT INTO propostas_orcamento (id_publicacao, id_prestador, valor, prazo_estimado, descricao, status)
          VALUES ($1, $2, $3, $4, $5, 'PENDENTE')
          RETURNING *;
        `, [pubId, req.user.id, numValor, prazo_estimado, descricao]);
        proposta = insertRes.rows[0];
      }

      // Atualizar status do pedido para EM_NEGOCIACAO se for solicitação
      await query(`UPDATE publicacoes SET status_servico = 'EM_NEGOCIACAO' WHERE id = $1 AND status_servico = 'ABERTO'`, [pubId]);

      // Notificar autor do pedido via Socket
      SocketService.transmitirUsuario(pub.id_autor, 'nova_proposta', {
        idPublicacao: pubId,
        tituloPublicacao: pub.titulo,
        propostaId: proposta.id,
        valor: numValor,
        prestadorNome: req.user.nome
      });

      res.status(201).json({
        message: '📋 Orçamento formal enviado com sucesso! O cliente foi notificado.',
        proposta
      });
    } catch (error: any) {
      console.error('Erro ao enviar proposta de orçamento:', error);
      res.status(500).json({ error: 'Erro interno ao registrar proposta de orçamento.' });
    }
  }

  /**
   * Listar Propostas de Orçamento de uma publicação
   */
  static async listarPropostas(req: AuthRequest, res: Response): Promise<void> {
    try {
      await ensureTables();
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const pubId = parseInt(String(req.params.id), 10);
      if (isNaN(pubId)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }
      const pubRes = await query('SELECT * FROM publicacoes WHERE id = $1', [pubId]);
      if (pubRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = pubRes.rows[0];
      const isAuthor = pub.id_autor === req.user.id;
      const isAdmin = req.user.tipo === 'ADMIN';

      let sql = `
        SELECT 
          po.*,
          u.nome AS prestador_nome, u.telefone AS prestador_telefone,
          u.nota_media AS prestador_nota, u.servicos_concluidos AS prestador_servicos,
          u.verificado AS prestador_verificado
        FROM propostas_orcamento po
        JOIN usuarios u ON po.id_prestador = u.id
        WHERE po.id_publicacao = $1
      `;
      const params: any[] = [pubId];

      if (!isAuthor && !isAdmin) {
        sql += ` AND po.id_prestador = $2`;
        params.push(req.user.id);
      }

      sql += ` ORDER BY po.criado_em DESC`;
      const result = await query(sql, params);

      res.json({
        total: result.rowCount,
        propostas: result.rows
      });
    } catch (error: any) {
      console.error('Erro ao listar propostas:', error);
      res.status(500).json({ error: 'Erro interno ao listar propostas.' });
    }
  }

  /**
   * Aceitar Proposta de Orçamento (Cliente aceita proposta do profissional)
   */
  static async aceitarProposta(req: AuthRequest, res: Response): Promise<void> {
    try {
      await ensureTables();
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const pubId = parseInt(String(req.params.id), 10);
      if (isNaN(pubId)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }
      const propostaId = parseInt(String(req.params.propostaId), 10);
      if (isNaN(propostaId)) {
        res.status(400).json({ error: 'ID de proposta inválido.' });
        return;
      }

      const pubRes = await query('SELECT * FROM publicacoes WHERE id = $1', [pubId]);
      if (pubRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = pubRes.rows[0];
      const isAuthor = pub.id_autor === req.user.id;
      const isAdmin = req.user.tipo === 'ADMIN';

      if (!isAuthor && !isAdmin) {
        res.status(403).json({ error: 'Apenas o autor do pedido pode aceitar propostas.' });
        return;
      }

      const propRes = await query('SELECT * FROM propostas_orcamento WHERE id = $1 AND id_publicacao = $2', [propostaId, pubId]);
      if (propRes.rowCount === 0) {
        res.status(404).json({ error: 'Proposta de orçamento não encontrada.' });
        return;
      }

      const proposta = propRes.rows[0];

      // Marcar proposta como ACEITA e recusar as demais
      await query(`UPDATE propostas_orcamento SET status = 'RECUSADA' WHERE id_publicacao = $1 AND id <> $2`, [pubId, propostaId]);
      const updateProp = await query(`UPDATE propostas_orcamento SET status = 'ACEITA' WHERE id = $1 RETURNING *`, [propostaId]);

      // Atualizar status da publicação para CONCLUIDO
      await query(`UPDATE publicacoes SET status_servico = 'CONCLUIDO' WHERE id = $1`, [pubId]);

      // Notificar prestador vencedor
      SocketService.transmitirUsuario(proposta.id_prestador, 'proposta_aceita', {
        idPublicacao: pubId,
        tituloPublicacao: pub.titulo,
        propostaId
      });

      res.json({
        message: '🎉 Proposta de orçamento aceita com sucesso! Você já pode combinar a execução do serviço.',
        proposta: updateProp.rows[0]
      });
    } catch (error: any) {
      console.error('Erro ao aceitar proposta:', error);
      res.status(500).json({ error: 'Erro interno ao aceitar proposta.' });
    }
  }

  /**
   * Avaliar Prestador após conclusão do serviço (Avaliação PontoCom)
   */
  static async avaliarPrestador(req: AuthRequest, res: Response): Promise<void> {
    try {
      await ensureTables();
      if (!req.user) {
        res.status(401).json({ error: 'Não autenticado.' });
        return;
      }

      const pubId = parseInt(String(req.params.id), 10);
      if (isNaN(pubId)) {
        res.status(400).json({ error: 'ID de publicação inválido.' });
        return;
      }
      const { id_prestador, nota, comentario } = req.body;
      const prestadorId = parseInt(String(id_prestador), 10);

      if (isNaN(prestadorId) || nota === undefined) {
        res.status(400).json({ error: 'Informe um ID válido do prestador e a nota de avaliação (1 a 5).' });
        return;
      }

      const numNota = parseInt(String(nota), 10);
      if (isNaN(numNota) || numNota < 1 || numNota > 5) {
        res.status(400).json({ error: 'A nota deve ser um número inteiro entre 1 e 5 estrelas.' });
        return;
      }

      const pubRes = await query('SELECT * FROM publicacoes WHERE id = $1', [pubId]);
      if (pubRes.rowCount === 0) {
        res.status(404).json({ error: 'Publicação não encontrada.' });
        return;
      }

      const pub = pubRes.rows[0];
      const isAuthor = pub.id_autor === req.user.id;
      const isAdmin = req.user.tipo === 'ADMIN';

      if (!isAuthor && !isAdmin) {
        res.status(403).json({ error: 'Apenas o autor da solicitação pode avaliar o prestador.' });
        return;
      }

      const existingAval = await query(
        'SELECT 1 FROM avaliacoes_prestador WHERE id_publicacao = $1 AND id_avaliador = $2',
        [pubId, req.user.id]
      );
      if (existingAval.rowCount && existingAval.rowCount > 0) {
        res.status(400).json({ error: 'Você já enviou uma avaliação para esta solicitação.' });
        return;
      }

      // Inserir avaliação
      const avalRes = await query(`
        INSERT INTO avaliacoes_prestador (id_publicacao, id_avaliador, id_prestador, nota, comentario)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING *;
      `, [pubId, req.user.id, prestadorId, numNota, comentario || '']);

      // Recalcular reputação do prestador
      const statsRes = await query(`
        SELECT 
          COUNT(*)::int AS total,
          ROUND(AVG(nota)::numeric, 2) AS media
        FROM avaliacoes_prestador
        WHERE id_prestador = $1
      `, [prestadorId]);

      const novaMedia = parseFloat(statsRes.rows[0]?.media || '5.00');
      const totalAval = parseInt(statsRes.rows[0]?.total || '1', 10);

      await query(`
        UPDATE usuarios 
        SET 
          nota_media = $1,
          total_avaliacoes = $2,
          servicos_concluidos = servicos_concluidos + 1,
          atualizado_em = NOW()
        WHERE id = $3
      `, [novaMedia, totalAval, prestadorId]);

      res.status(201).json({
        message: '⭐ Avaliação registrada com sucesso! Obrigado por fortalecer a reputação dos profissionais locais.',
        avaliacao: avalRes.rows[0],
        novaMedia,
        totalAval
      });
    } catch (error: any) {
      console.error('Erro ao avaliar prestador:', error);
      res.status(500).json({ error: 'Erro interno ao registrar avaliação do prestador.' });
    }
  }
}
