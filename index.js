
import 'dotenv/config';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import mysql from 'mysql2/promise';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  proto,
  getMediaKeys
} from '@whiskeysockets/baileys';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TEMP_DIR = path.join(ROOT, 'temp');
const SESSION_DIR = path.resolve(ROOT, process.env.SESSION_DIR || 'baileys_auth');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const MAX_VIDEO_SECONDS = Math.max(1, Number(process.env.MAX_VIDEO_SECONDS || 25));
const MAX_STICKER_BYTES = Math.min(500 * 1024, Number(process.env.MAX_STICKER_BYTES || 500 * 1024));
const MAX_AUDIO_BYTES = Number(process.env.MAX_AUDIO_BYTES || 2 * 1024 * 1024);
const STICKER_SIZE = 512;
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';
const AUTO_MULTI_STICKER_SECONDS = 30;

await fsp.mkdir(TEMP_DIR, { recursive: true });

// -------------------- MySQL --------------------
let dbPool;

async function connectDB() {
  dbPool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 10),
    queueLimit: 0,
    charset: 'utf8mb4',
  });

  await dbPool.query('SELECT 1');
  console.log('✅ Banco MySQL conectado');

  const [columns] = await dbPool.query('SHOW COLUMNS FROM stickers');
  const names = new Set(columns.map(c => c.Field));

  if (!names.has('audio_file_name')) {
    await dbPool.query(
      'ALTER TABLE stickers ADD COLUMN audio_file_name VARCHAR(255) NULL'
    );
    console.log('🛠️ Coluna audio_file_name adicionada');
  }

  if (!names.has('is_sound')) {
    await dbPool.query(
      'ALTER TABLE stickers ADD COLUMN is_sound TINYINT(1) NOT NULL DEFAULT 0'
    );
    console.log('🛠️ Coluna is_sound adicionada');
  }
}

async function saveStickerToDB(
  contactName,
  contactId,
  isGroup,
  groupName,
  fileName,
  audioFileName = null
) {
  await dbPool.execute(
    `INSERT INTO stickers
      (contact_name, contact_id, is_group, group_name,
       file_name, audio_file_name, is_sound)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      contactName,
      contactId,
      isGroup ? 1 : 0,
      groupName,
      fileName,
      audioFileName,
      audioFileName ? 1 : 0,
    ]
  );
}

async function hasRecentSticker(contactId) {
  const [rows] = await dbPool.execute(
    `SELECT id
     FROM stickers
     WHERE contact_id = ?
       AND created_at >= DATE_SUB(
         NOW(),
         INTERVAL ? SECOND
       )
     ORDER BY created_at DESC
     LIMIT 1`,
    [
      contactId,
      AUTO_MULTI_STICKER_SECONDS,
    ]
  );

  return rows.length > 0;
}

async function getStickersByContact(contactId) {
  const [rows] = await dbPool.execute(
    `SELECT file_name, audio_file_name, is_sound
     FROM stickers
     WHERE contact_id = ?
     ORDER BY id ASC`,
    [contactId]
  );

  return rows;
}

async function getStickerCounts(contactId) {
  const [rows] = await dbPool.execute(
    `SELECT is_group, COUNT(*) AS total
     FROM stickers
     WHERE contact_id = ?
     GROUP BY is_group`,
    [contactId]
  );

  return rows;
}

// -------------------- Sound Stickers --------------------

const pendingStickerAudio = new Map();
const PATCHED = Symbol.for('phcore.baileys.sound-sticker-patched');
const MESSAGE_PATCHED = Symbol.for(
  'phcore.baileys.sound-sticker-message-patched'
);

const keyOf = hash => Buffer.from(hash).toString('base64');

function attachStickerAudio(fileSha256, audioMessageBytes) {
  pendingStickerAudio.set(keyOf(fileSha256), audioMessageBytes);
}

function detachStickerAudio(fileSha256) {
  pendingStickerAudio.delete(keyOf(fileSha256));
}


function installSoundStickerPatch() {
  const StickerMessage = proto.Message.StickerMessage;
  const Message = proto.Message;

  if (!StickerMessage?.encode || !Message?.encode) {
    throw new Error(
      'Baileys não expôs os encoders necessários para Sound Sticker.'
    );
  }

  // Patch do StickerMessage: adiciona os campos 24 e 26.
  if (!StickerMessage.encode[PATCHED]) {
    const originalStickerEncode = StickerMessage.encode;

    const patchedStickerEncode = function (message, writer) {
      const result = originalStickerEncode.call(
        this,
        message,
        writer
      );

      if (message?.fileSha256) {
        const audioBytes = pendingStickerAudio.get(
          keyOf(message.fileSha256)
        );

        if (audioBytes) {
          // Campo 24: valor 0, presente na estrutura atual.
          result.uint32((24 << 3) | 0).uint32(0);

          // Campo 25: emoji da figurinha.
          result.uint32((25 << 3) | 2).string('🔊');

          // Campo 26: AudioMessage serializado.
          result.uint32((26 << 3) | 2).bytes(audioBytes);
        }
      }

      return result;
    };

    patchedStickerEncode[PATCHED] = true;
    StickerMessage.encode = patchedStickerEncode;
  }

  // Patch da Message: cria o envelope externo 134 -> 1.
  if (!Message.encode[MESSAGE_PATCHED]) {
    const originalMessageEncode = Message.encode;

    const patchedMessageEncode = function (message, writer) {
      const sticker = message?.stickerMessage;

      const audioBytes = sticker?.fileSha256
        ? pendingStickerAudio.get(keyOf(sticker.fileSha256))
        : null;

      // Mensagens normais continuam usando o encoder original.
      if (!audioBytes) {
        return originalMessageEncode.call(this, message, writer);
      }

      // Mantém os demais campos da mensagem fora do envelope.
      const outerMessage = { ...message };
      delete outerMessage.stickerMessage;

      const output = originalMessageEncode.call(
        this,
        outerMessage,
        writer
      );

      // Cria a mensagem interna contendo o StickerMessage.
      // O patch anterior adicionará o áudio no campo 26.
      const innerBytes = originalMessageEncode.call(
        this,
        {
          stickerMessage: sticker,
        }
      ).finish();

      // Message.audioStickerMessage:
      // campo 134 -> FutureProofMessage.message (campo 1).
      output
        .uint32((134 << 3) | 2)
        .fork()
        .uint32((1 << 3) | 2)
        .bytes(innerBytes)
        .ldelim();

      return output;
    };

    patchedMessageEncode[MESSAGE_PATCHED] = true;
    Message.encode = patchedMessageEncode;
  }

  console.log(
    '🔊 Patch Sound Sticker instalado (campos 134, 24 e 26)'
  );
}


function ownJidFor(sock, chatJid) {
  const me = sock.user || {};

  return chatJid.endsWith('@lid') && me.lid
    ? me.lid
    : me.id;
}

function makeRiffChunk(type, payload) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32LE(payload.length, 4);

  return Buffer.concat([
    header,
    payload,
    payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0),
  ]);
}

function addSoundStickerMetadata(webp, audio) {
  if (
    webp.toString('ascii', 0, 4) !== 'RIFF' ||
    webp.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('O arquivo da figurinha não é um WebP RIFF válido.');
  }

  const soundHash = crypto
    .createHash('sha256')
    .update(audio)
    .digest('base64');

  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': crypto.randomUUID(),
    'sticker-pack-name': 'PH Core StickerMaker',
    'sticker-pack-publisher': 'PH Core',
    emojis: ['🔊'],
    'sound-sha256': soundHash,
  }), 'utf8');

  const tiff = Buffer.from([
    // Cabeçalho TIFF little-endian
    0x49, 0x49, 0x2a, 0x00,
    0x08, 0x00, 0x00, 0x00,

    // Quantidade de entradas IFD
    0x01, 0x00,

    // Tag 0x5741 (Sound Sticker)
    0x41, 0x57,
    0x07, 0x00,

    // Tamanho do JSON (será preenchido abaixo)
    0x00, 0x00, 0x00, 0x00,

    // Offset do JSON: 26 bytes
    0x1a, 0x00, 0x00, 0x00,

    // Próximo IFD: nenhum
    0x00, 0x00, 0x00, 0x00,
  ]);

  tiff.writeUInt32LE(json.length, 14);

  const exif = makeRiffChunk(
    'EXIF',
    Buffer.concat([tiff, json])
  );

  const chunks = [];
  let offset = 12;
  let vp8xFound = false;

  while (offset + 8 <= webp.length) {
    const type = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);

    if (end > webp.length) {
      throw new Error('Chunk WebP truncado.');
    }

    if (type !== 'EXIF') {
      const chunk = Buffer.from(webp.subarray(offset, end));

      if (type === 'VP8X') {
        chunk[8] |= 0x08;
        vp8xFound = true;
      }

      chunks.push(chunk);
    }

    offset = end;
  }

  if (offset !== webp.length) {
    throw new Error('Estrutura RIFF/WebP inválida.');
  }

  if (!vp8xFound) {
    throw new Error(
      'WebP animado sem chunk VP8X; não é possível marcar EXIF.'
    );
  }

  const body = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    ...chunks,
    exif,
  ]);

  const riffHeader = Buffer.alloc(8);
  riffHeader.write('RIFF', 0, 'ascii');
  riffHeader.writeUInt32LE(body.length, 4);

  console.log('[WEBP] Chunks:', chunks.map(chunk =>
    chunk.toString('ascii', 0, 4)
  ));

  console.log('[WEBP] Tamanho original:', webp.length);
  console.log('[WEBP] Tamanho final:', riffHeader.readUInt32LE(4) + 8);

    return Buffer.concat([riffHeader, body]);
  }

async function createAudioStreamingSidecar(audioBuffer, audioMessage) {
  if (!audioMessage?.mediaKey || !audioMessage?.fileEncSha256) {
    throw new Error(
      'Upload do áudio não retornou mediaKey/fileEncSha256.'
    );
  }

  const { iv, cipherKey, macKey } = await getMediaKeys(
    Buffer.from(audioMessage.mediaKey),
    'audio'
  );

  if (!iv || !cipherKey || !macKey) {
    throw new Error('Não foi possível derivar as chaves do áudio.');
  }

  const cipher = crypto.createCipheriv(
    'aes-256-cbc',
    cipherKey,
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(audioBuffer),
    cipher.final(),
  ]);

  const mac = crypto.createHmac('sha256', macKey)
    .update(iv)
    .update(encrypted)
    .digest()
    .subarray(0, 10);

  const encryptedHash = crypto.createHash('sha256')
    .update(encrypted)
    .update(mac)
    .digest();

  const expectedHash = Buffer.from(audioMessage.fileEncSha256);

  if (
    encryptedHash.length !== expectedHash.length ||
    !crypto.timingSafeEqual(encryptedHash, expectedHash)
  ) {
    throw new Error(
      'O áudio cifrado não corresponde ao upload realizado pelo WhatsApp.'
    );
  }

  const parts = [];

  for (let start = 0; start < encrypted.length; start += 64 * 1024) {
    const previous = start === 0
      ? iv
      : encrypted.subarray(start - 16, start);

    const chunk = encrypted.subarray(start, start + 64 * 1024);

    parts.push(
      crypto.createHmac('sha256', macKey)
        .update(previous)
        .update(chunk)
        .digest()
        .subarray(0, 10)
    );
  }

  return Buffer.concat(parts);
}

async function sendSoundSticker(sock, jid, webpPath, oggPath, quoted) {
  const upload = {
    upload: sock.waUploadToServer,
  };

  const audioBuffer = await fsp.readFile(oggPath);
  const originalWebp = await fsp.readFile(webpPath);

  // Adiciona EXIF e hash do áudio à figurinha.
  const soundWebp = addSoundStickerMetadata(
    originalWebp,
    audioBuffer
  );

  const audioUpload = await prepareWAMessageMedia(
    {
      audio: audioBuffer,
      mimetype: AUDIO_MIMETYPE,
      ptt: false,
    },
    upload
  );

  const stickerUpload = await prepareWAMessageMedia(
    {
      sticker: soundWebp,
      isAnimated: true,
    },
    upload
  );

  const a = audioUpload.audioMessage;

  // Gera o streamingSidecar do áudio.
  a.streamingSidecar = await createAudioStreamingSidecar(
    audioBuffer,
    a
  );

  const duration = Math.max(
    1,
    Math.ceil(await getDuration(oggPath))
  );

  const audioProto = proto.Message.AudioMessage.create({
    ...a,
    seconds: duration,
    ptt: false,
  });

  const audioBytes = proto.Message.AudioMessage
    .encode(audioProto)
    .finish();

  const sticker = stickerUpload.stickerMessage;

  const dimensions = await new Promise((resolve, reject) => {
    const child = spawn(FFPROBE, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'json',
      webpPath,
    ]);

    let output = '';

    child.stdout.on('data', d => output += d.toString());
    child.on('error', reject);

    child.on('close', code => {
      if (code !== 0) {
        return reject(
          new Error('Falha ao obter dimensões do sticker.')
        );
      }

      try {
        const stream = JSON.parse(output).streams[0];

        resolve({
          width: stream.width,
          height: stream.height,
        });
      } catch (error) {
        reject(error);
      }
    });
  });

  sticker.width = dimensions.width;
  sticker.height = dimensions.height;
  sticker.isAnimated = true;

  attachStickerAudio(sticker.fileSha256, audioBytes);

  try {
    const outgoing = generateWAMessageFromContent(
      jid,
      {
        stickerMessage: sticker,
      },
      {
        quoted,
        userJid: ownJidFor(sock, jid),
      }
    );

    const encoded = proto.Message.encode(outgoing.message).finish();

    if (!encoded || encoded.length === 0) {
      throw new Error('Falha ao serializar Sound Sticker');
    }

    await sock.relayMessage(
      jid,
      outgoing.message,
      {
        messageId: outgoing.key.id,
      }
    );
  } finally {
    detachStickerAudio(sticker.fileSha256);
  }
}

// -------------------- FFmpeg --------------------

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      ...options,
    });

    let stderr = '';

    child.stderr.on('data', d => {
      stderr += d.toString();
    });

    child.on('error', reject);

    child.on('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${command} terminou com código ${code}: ${stderr.slice(-2500)}`
          )
        );
      }
    });
  });
}

async function getDuration(file) {
  const args = [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    file,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(FFPROBE, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';

    child.stdout.on('data', d => out += d.toString());
    child.stderr.on('data', d => err += d.toString());

    child.on('error', reject);

    child.on('close', code => {
      const n = Number.parseFloat(out.trim());

      if (code !== 0 || !Number.isFinite(n)) {
        reject(new Error(`ffprobe falhou: ${err}`));
      } else {
        resolve(n);
      }
    });
  });
}

async function hasAudio(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      FFPROBE,
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_type',
        '-of',
        'csv=p=0',
        file,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let out = '';
    let err = '';

    child.stdout.on('data', d => out += d.toString());
    child.stderr.on('data', d => err += d.toString());

    child.on('error', reject);

    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(`ffprobe falhou ao verificar áudio: ${err}`));
      } else {
        resolve(
          out.trim().split(/\r?\n/).some(
            line => line.trim() === 'audio'
          )
        );
      }
    });
  });
}


async function convertImageToWebp(input, output) {
  await run(FFMPEG, [
    '-y',
    '-i', input,
    '-frames:v', '1',
    '-vf',
    `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-q:v', '85',
    '-compression_level', '6',
    output,
  ]);
}



async function convertVideoToSticker(input, webpOutput, audioOutput) {
  const duration = Math.min(await getDuration(input), MAX_VIDEO_SECONDS);

  if (!Number.isFinite(duration) || duration < 0.25) {
    throw new Error('Vídeo muito curto ou duração inválida.');
  }

  const audioExists = await hasAudio(input);

  // Tenta diferentes combinações até conseguir um WebP abaixo de 480 KB.
  // Deixamos margem em relação ao limite de 512 KB do WhatsApp.
  const targetBytes = 480 * 1024;

  const profiles = [
    { size: 512, fps: 10, qualities: [65, 55, 45, 35] },
    { size: 448, fps: 10, qualities: [55, 45, 35, 25] },
    { size: 384, fps: 8, qualities: [55, 45, 35, 25] },
    { size: 320, fps: 8, qualities: [45, 35, 25, 18] },
    { size: 256, fps: 6, qualities: [35, 25, 18] },
  ];

  let success = false;
  let finalQuality = 0;
  let finalSize = 0;
  let finalFps = 0;

  for (const profile of profiles) {
    
    const filter =
      `fps=${profile.fps},` +
      `scale=${profile.size}:${profile.size}:force_original_aspect_ratio=decrease,`;


    for (const quality of profile.qualities) {
      await run(FFMPEG, [
        '-y',
        '-i', input,
        '-t', String(duration),
        '-an',
        '-vf', filter,
        '-loop', '0',
        '-vsync', '0',
        '-vcodec', 'libwebp',
        '-lossless', '0',
        '-q:v', String(quality),
        '-compression_level', '6',
        '-preset', 'default',
        webpOutput,
      ]);

      const stat = await fsp.stat(webpOutput);

      console.log(
        `[STICKER] ${profile.size}px | ${profile.fps} FPS | qualidade ${quality} | ${(stat.size / 1024).toFixed(1)} KB`
      );

      if (stat.size <= targetBytes) {
        success = true;
        finalQuality = quality;
        finalSize = stat.size;
        finalFps = profile.fps;
        break;
      }
    }

    if (success) break;
  }

  if (!success) {
    throw new Error(
      `Não foi possível reduzir o sticker abaixo de ${targetBytes} bytes.`
    );
  }

  // Extrai o áudio original para Sound Sticker, quando existir.
  if (audioExists) {
    await run(FFMPEG, [
      '-y',
      '-i', input,
      '-t', String(duration),
      '-vn',
      '-map', '0:a:0',
      '-ac', '1',
      '-ar', '48000',
      '-af', 'aresample=async=1:first_pts=0',
      '-c:a', 'libopus',
      '-b:a', process.env.AUDIO_BITRATE || '64k',
      '-application', 'audio',
      '-map_metadata', '-1',
      '-f', 'ogg',
      audioOutput,
    ]);

    const audioStat = await fsp.stat(audioOutput);
   
    console.log(
      `[AUDIO] OGG gerado: ${(audioStat.size / 1024).toFixed(1)} KB`
    );

    if (audioStat.size > MAX_AUDIO_BYTES) {
      throw new Error(
        `Áudio excedeu o limite configurado (${audioStat.size} bytes).`
      );
    }
  }

  console.log(
    `[STICKER] Conversão concluída: ${(finalSize / 1024).toFixed(1)} KB | ${finalFps} FPS | ${finalSize}px`
  );

  return {
    duration,
    hasAudio: audioExists,
    quality: finalQuality,
  };
}


async function convertVideoToSilentSticker(input, output) {
  const duration = Math.min(
    await getDuration(input),
    MAX_VIDEO_SECONDS
  );

  const filter =
    `fps=10,scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:force_divisible_by=2`;

  for (const q of [65, 55, 45, 35, 25, 18]) {
    await run(FFMPEG, [
      '-y',
      '-i',
      input,
      '-t',
      String(duration),
      '-an',
      '-vf',
      filter,
      '-loop',
      '0',
      '-vsync',
      '0',
      '-vcodec',
      'libwebp',
      '-lossless',
      '0',
      '-q:v',
      String(q),
      '-compression_level',
      '6',
      output,
    ]);

    if ((await fsp.stat(output)).size <= MAX_STICKER_BYTES) {
      return;
    }
  }

  throw new Error(
    'Não foi possível gerar WebP dentro do limite de tamanho do WhatsApp.'
  );
}

// -------------------- Mensagens e mídias --------------------

function unwrapMessage(message) {
  let m = message;

  for (let i = 0; i < 6; i++) {
    if (m?.ephemeralMessage?.message) {
      m = m.ephemeralMessage.message;
    } else if (m?.viewOnceMessage?.message) {
      m = m.viewOnceMessage.message;
    } else if (m?.viewOnceMessageV2?.message) {
      m = m.viewOnceMessageV2.message;
    } else if (m?.documentWithCaptionMessage?.message) {
      m = m.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }

  return m || {};
}

function getText(message) {
  const m = unwrapMessage(message);

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  );
}

function getMediaType(message) {
  const m = unwrapMessage(message);

  if (m.imageMessage) return 'image';
  if (m.videoMessage) return 'video';

  return null;
}

function safeName(ext) {
  return `${Date.now()}_${crypto.randomBytes(5).toString('hex')}${ext}`;
}

async function downloadIncomingMedia(sock, message) {
  const buffer = await downloadMediaMessage(
    message,
    'buffer',
    {},
    {
      logger: pino({ level: 'silent' }),
      reuploadRequest: sock.updateMediaMessage,
    }
  );

  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new Error('Não foi possível baixar a mídia recebida.');
  }

  return buffer;
}

function getSender(message) {
  const jid = message.key.remoteJid || '';
  const isGroup = jid.endsWith('@g.us');

  const contactId = isGroup
    ? (message.key.participant || message.key.participantAlt || jid)
    : jid;

  const contactName = message.pushName || 'Desconhecido';

  return {
    isGroup,
    contactId,
    contactName,
    groupName: null,
  };
}

async function createStickerFromBuffer(
  buffer,
  type,
  { allowSound = true } = {}
) {
  if (!['image', 'video'].includes(type)) {
    throw new Error('Envie uma imagem ou vídeo.');
  }

  const id = crypto.randomBytes(8).toString('hex');

  const input = path.join(TEMP_DIR, `${id}.input`);
  const webp = path.join(TEMP_DIR, `${id}.webp`);
  const ogg = path.join(TEMP_DIR, `${id}.ogg`);

  try {
    await fsp.writeFile(input, buffer);

    let isSound = false;

    if (type === 'image') {
      await convertImageToWebp(input, webp);
    } else if (allowSound) {
      const result = await convertVideoToSticker(
        input,
        webp,
        ogg
      );

      isSound = result.hasAudio;

      if (!isSound) {
        await convertVideoToSilentSticker(input, webp);
      }
    } else {
      await convertVideoToSilentSticker(input, webp);
    }

    return {
      webp,
      ogg: isSound ? ogg : null,
      isSound,
    };
  } catch (error) {
    await Promise.all(
      [webp, ogg].map(f =>
        fsp.rm(f, { force: true }).catch(() => {})
      )
    );

    throw error;
  } finally {
    await fsp.rm(input, { force: true }).catch(() => {});
  }
}

async function createStickerFromIncoming(
  sock,
  message,
  { allowSound = true } = {}
) {
  const type = getMediaType(message.message);

  if (!type) {
    throw new Error('Envie uma imagem ou vídeo.');
  }

  const buffer = await downloadIncomingMedia(sock, message);

  return createStickerFromBuffer(
    buffer,
    type,
    { allowSound }
  );
}

async function sendStickerResult(
  sock,
  jid,
  quotedMessage,
  result,
  sender
) {
  const stickerFile = safeName('.webp');
  const audioFile = result.isSound ? safeName('.ogg') : null;

  const stickerPath = path.join(TEMP_DIR, stickerFile);

  const audioPath = audioFile
    ? path.join(TEMP_DIR, audioFile)
    : null;

  await fsp.copyFile(result.webp, stickerPath);

  if (audioPath) {
    await fsp.copyFile(result.ogg, audioPath);
  }

  try {
    if (result.isSound && audioPath) {
      await sendSoundSticker(
        sock,
        jid,
        stickerPath,
        audioPath,
        quotedMessage
      );
    } else {
      await sock.sendMessage(
        jid,
        {
          sticker: await fsp.readFile(stickerPath),
        },
        {
          quoted: quotedMessage,
        }
      );
    }

    await saveStickerToDB(
      sender.contactName,
      sender.contactId,
      sender.isGroup,
      sender.groupName,
      stickerFile,
      audioFile
    );
  } catch (error) {
    await Promise.all(
      [stickerPath, audioPath]
        .filter(Boolean)
        .map(f => fsp.rm(f, { force: true }).catch(() => {}))
    );

    throw error;
  }
}

// -------------------- Sessões e comandos --------------------

const waitingForSticker = new Map();
const multiStickerSessions = new Map();
const processingChats = new Set();

// Obtém os identificadores possíveis de quem enviou a mensagem.
// O Baileys pode identificar o participante por PN ou LID.
function getMessageParticipantIds(message) {
  const jid = message.key.remoteJid || '';

  const ids = jid.endsWith('@g.us')
    ? [
        message.key.participant,
        message.key.participantAlt,
      ]
    : [jid];

  return [...new Set(ids.filter(Boolean))];
}

// Cria uma sessão vinculada ao participante que iniciou.
function createStickerSession(message) {
  const ownerIds = getMessageParticipantIds(message);

  return {
    ownerIds,
    ownerId: ownerIds[0] || null,
    startedAt: Date.now(),
  };
}

// Verifica se a mensagem pertence ao dono da sessão.
function isStickerSessionOwner(session, message) {
  if (!session) return false;

  const incomingIds = getMessageParticipantIds(message);

  return incomingIds.some(id =>
    session.ownerIds.includes(id)
  );
}

// Retorna a sessão ativa do grupo.
function getActiveStickerSession(jid) {
  return (
    waitingForSticker.get(jid) ||
    multiStickerSessions.get(jid) ||
    null
  );
}

async function sendText(sock, jid, text, quoted) {
  return sock.sendMessage(
    jid,
    { text },
    quoted ? { quoted } : {}
  );
}

async function processSingleSticker(sock, message, sender) {
  const jid = message.key.remoteJid;

  await sendText(
    sock,
    jid,
    '🤖 Recebi sua mídia! Processando a figurinha...',
    message
  );

  let result;

  try {
    result = await createStickerFromIncoming(
      sock,
      message,
      { allowSound: true }
    );

    await sendStickerResult(
      sock,
      jid,
      message,
      result,
      sender
    );

    await sendText(
      sock,
      jid,
      result.isSound
        ? '🔊 Sound Sticker criado e salvo com sucesso!'
        : '✅ Sticker criado e salvo com sucesso!',
      message
    );
  } finally {
    if (result) {
      await Promise.all(
        [result.webp, result.ogg]
          .filter(Boolean)
          .map(f => fsp.rm(f, { force: true }).catch(() => {}))
      );
    }
  }
}

async function processBatch(sock, jid, queue) {
  if (!queue.length) {
    return sendText(
      sock,
      jid,
      '🤖 Nenhuma mídia recebida. Processo cancelado.'
    );
  }

  await sendText(
    sock,
    jid,
    `🤖 Processando ${queue.length} sticker(s)...`
  );

  let processed = 0;
  let failed = 0;
  let sound = 0;

  for (const item of queue) {
    let result;

    try {
      const mediaBuffer = await item.mediaPromise;

      result = await createStickerFromBuffer(
        mediaBuffer,
        item.mediaType,
        { allowSound: true }
      );

      await sendStickerResult(
        sock,
        jid,
        item.message,
        result,
        item.sender
      );

      processed++;

      if (result.isSound) sound++;
    } catch (error) {
      failed++;
      console.error('Erro no lote:', error.message);
    } finally {
      if (result) {
        await Promise.all(
          [result.webp, result.ogg]
            .filter(Boolean)
            .map(f => fsp.rm(f, { force: true }).catch(() => {}))
        );
      }
    }
  }

  await sendText(
    sock,
    jid,
    `🤖 Processamento concluído!
✅ Sucesso: ${processed}
🔊 Com som: ${sound}
❌ Falha: ${failed}`
  );
}

// -------------------- Comando !tomarnocu --------------------
// Comando que insulta todos os participantes do grupo, exceto quem executou o comando e os que estão na lista de exceções.


const TOMAR_NOCU_EXCEPTIONS_FILE = path.join(
  ROOT,
  'tomarnocu-excecoes.json'
);

const TOMAR_NOCU_INSULTS = [
  'vai tomar no cu',
  'vai se foder',
  'vai pro caralho',
  'vai pro inferno',
  'vai se lascar',
  'vai se danar',
  'vai se ferrar',
  'vai se catar',
  'Seca minha bct'
];

// Guarda o histórico de insultos por contato.
// Cada contato percorre a lista antes de repetir.
const insultHistory = new Map();

// Carrega as exceções do JSON.
async function getTomarNoCuExceptions() {
  try {
    const content = await fsp.readFile(
      TOMAR_NOCU_EXCEPTIONS_FILE,
      'utf8'
    );

    const exceptions = JSON.parse(content);

    if (
      !exceptions ||
      typeof exceptions !== 'object' ||
      Array.isArray(exceptions)
    ) {
      throw new Error('Formato inválido no JSON de exceções.');
    }

    return exceptions;
  } catch (error) {
    if (error.code === 'ENOENT') {
      await fsp.writeFile(
        TOMAR_NOCU_EXCEPTIONS_FILE,
        '{}\n',
        'utf8'
      );

      return {};
    }

    console.error(
      '[TOMAR NOCU] Erro ao carregar exceções:',
      error.message
    );

    return {};
  }
}

// Normaliza números e JIDs para comparar contatos.
function normalizeTomarNoCuId(id) {
  if (!id) return '';

  return String(id)
    .split('@')[0]
    .split(':')[0]
    .replace(/\D/g, '');
}

// Procura exceções pelo JID completo ou pelo número.
function findTomarNoCuException(exceptions, participant) {
  const possibleIds = [
    participant.id,
    participant.phoneNumber,
    participant.lid,
  ].filter(Boolean);

  for (const id of possibleIds) {
    const normalized = normalizeTomarNoCuId(id);

    for (const [key, value] of Object.entries(exceptions)) {
      if (
        key === id ||
        normalizeTomarNoCuId(key) === normalized
      ) {
        return {
          found: true,
          insult: String(value ?? '').trim(),
        };
      }
    }
  }

  return {
    found: false,
    insult: '',
  };
}

// Seleciona insultos sem repetir até percorrer a lista.
function getNextTomarNoCuInsult(contactId) {
  let history = insultHistory.get(contactId);

  if (!history || history.remaining.length === 0) {
    const shuffled = [...TOMAR_NOCU_INSULTS];

    // Embaralhamento Fisher-Yates.
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));

      [shuffled[i], shuffled[j]] = [
        shuffled[j],
        shuffled[i],
      ];
    }

    // Evita que o primeiro insulto do novo ciclo
    // seja igual ao último do ciclo anterior.
    if (
      history?.last &&
      shuffled.length > 1 &&
      shuffled[0] === history.last
    ) {
      [shuffled[0], shuffled[1]] = [
        shuffled[1],
        shuffled[0],
      ];
    }

    history = {
      remaining: shuffled,
      last: history?.last || null,
    };
  }

  const insult = history.remaining.shift();

  history.last = insult;

  insultHistory.set(contactId, history);

  return insult;
}

// Executa o comando no grupo.
async function handleTomarNoCu(sock, message, sender) {
  const jid = message.key.remoteJid;

  if (!jid?.endsWith('@g.us')) {
    await sendText(
      sock,
      jid,
      '🤖 Esse comando só funciona em grupos.',
      message
    );

    return;
  }

  try {
    const metadata = await sock.groupMetadata(jid);

    if (!metadata?.participants?.length) {
      throw new Error('Não foi possível obter os participantes.');
    }

    const exceptions = await getTomarNoCuExceptions();

    const creatorId =
      message.key.participant ||
      message.key.participantAlt ||
      sender.contactId;

    const creatorMention =
      `@${String(creatorId).split('@')[0].split(':')[0]}`;

    const botIds = [
      sock.user?.id,
      sock.user?.lid,
    ].filter(Boolean);

    const mentions = new Set([creatorId]);

    const lines = [];

    let ignored = 0;
    let processed = 0;

    for (const participant of metadata.participants) {
      const participantId = participant.id;

      if (!participantId) continue;

      // Não marca o próprio bot.
      const isBot = botIds.some(botId =>
        botId === participantId ||
        normalizeTomarNoCuId(botId) ===
          normalizeTomarNoCuId(participantId)
      );

      if (isBot) continue;

      // Não insulta quem executou o comando.
      const isCreator =
        participantId === creatorId ||
        normalizeTomarNoCuId(participantId) ===
          normalizeTomarNoCuId(creatorId) ||
        (
          participant.phoneNumber &&
          normalizeTomarNoCuId(participant.phoneNumber) ===
            normalizeTomarNoCuId(creatorId)
        );

      if (isCreator) continue;

      // Verifica as exceções.
      const exception = findTomarNoCuException(
        exceptions,
        participant
      );

      if (exception.found && !exception.insult) {
        ignored++;
        continue;
      }

      const insult = exception.found
        ? exception.insult
        : getNextTomarNoCuInsult(participantId);

      const targetMention =
        `@${String(participantId).split('@')[0].split(':')[0]}`;

      mentions.add(participantId);

      lines.push(
        `${creatorMention} ${insult} ${targetMention}`
      );

      processed++;
    }

    if (!lines.length) {
      await sendText(
        sock,
        jid,
        '🤷‍♂️ Não encontrei ninguém para insultar. Todo mundo está protegido ou só sobrou você!',
        message
      );

      return;
    }

    const header =
      `🤡 *OPERAÇÃO TOMAR NO CU*\n` +
      `━━━━━━━━━━━━━━━━━━\n`;

    const footer =
      `\n━━━━━━━━━━━━━━━━━━\n` +
      `💀 Alvos: ${processed}\n` +
      `🛡️ Ignorados pelas exceções: ${ignored}`;

    await sock.sendMessage(
      jid,
      {
        text: header + lines.join('\n') + footer,
        mentions: [...mentions],
      },
      {
        quoted: message,
      }
    );

    console.log(
      `[TOMAR NOCU] Grupo: ${metadata.subject} | ` +
      `Alvos: ${processed} | Ignorados: ${ignored}`
    );

  } catch (error) {
    console.error(
      '[TOMAR NOCU] Erro:',
      error
    );

    await sendText(
      sock,
      jid,
      '🤖 Não consegui executar o comando. Verifique se o bot consegue acessar os participantes do grupo.',
      message
    );
  }
}


async function handleCommand(sock, message, sender, text) {
  const jid = message.key.remoteJid;
  const lower = text.trim().toLowerCase();

  // Verifica se já existe uma sessão neste grupo.
  const activeSession = getActiveStickerSession(jid);

  // Outra pessoa não pode assumir ou modificar a sessão.
  if (
    activeSession &&
    !isStickerSessionOwner(activeSession, message)
  ) {
    return true;
  }
/*
  if (lower === '!tomarnocu') {
    await handleTomarNoCu(sock, message, sender);
    return true;
  }*/

  // Inicia sessão individual ou detecta múltiplos automaticamente.
  if (lower === '!sticker') {

    // Verifica se o usuário gerou algum sticker recentemente.
    const hasRecent = await hasRecentSticker(
      sender.contactId
    );

    // Se encontrou um sticker recente, ativa o modo múltiplos.
    if (hasRecent) {

      waitingForSticker.delete(jid);

      multiStickerSessions.set(jid, {
        ...createStickerSession(message),
        queue: [],
      });

      await sendText(
        sock,
        jid,
        `🤖 Detectei que você acabou de gerar um sticker!

        📦 Modo múltiplos stickers ativado automaticamente.

        Envie agora suas imagens e vídeos.
        Quando terminar, digite !pronto para processar tudo.`,
        message
      );

      console.log(
        `[AUTO MULTI] ${sender.contactName} (${sender.contactId}) ativou o modo múltiplos automaticamente.`
      );

      return true;
    }

    // Caso contrário, mantém o comportamento individual.
    multiStickerSessions.delete(jid);

    waitingForSticker.set(
      jid,
      createStickerSession(message)
    );

    await sendText(
      sock,
      jid,
      '🤖 Envie agora uma imagem ou vídeo. Vídeos com áudio serão convertidos em Sound Stickers.',
      message
    );

    return true;
  }

  // Inicia sessão de múltiplos stickers.
  if (lower === '!stickers') {
    waitingForSticker.delete(jid);

    multiStickerSessions.set(jid, {
      ...createStickerSession(message),
      queue: [],
    });

    await sendText(
      sock,
      jid,
      '🤖 Modo múltiplos stickers ativado! Envie várias imagens ou vídeos e digite !pronto quando terminar.',
      message
    );

    return true;
  }

  // Finaliza somente a sessão de quem executou !stickers.
  if (lower === '!pronto') {
    const session = multiStickerSessions.get(jid);

    if (!session) return false;

    if (!isStickerSessionOwner(session, message)) {
      return true;
    }

    const queue = session.queue || [];

    multiStickerSessions.delete(jid);

    await processBatch(sock, jid, queue);

    return true;
  }

  if (lower === '!todos' || lower === '!relatorio') {
    try {
      const rows = await getStickerCounts(sender.contactId);

      let total = 0;
      let groupCount = 0;
      let privateCount = 0;

      for (const row of rows) {
        total += Number(row.total);

        if (row.is_group) {
          groupCount += Number(row.total);
        } else {
          privateCount += Number(row.total);
        }
      }

      await sendText(
        sock,
        jid,
        `🤖 Você já gerou ${total} sticker(s)
✅ Pelo grupo: ${groupCount}
✅ Pelo privado: ${privateCount}

Para exibir os stickers, digite !exibir`,
        message
      );
    } catch (error) {
      console.error('Erro no relatório:', error);

      await sendText(
        sock,
        jid,
        '🤖 Erro ao gerar relatório. Tente novamente mais tarde.',
        message
      );
    }

    return true;
  }

  if (lower.startsWith('!exibir')) {
    try {
      let page = 1;

      const match = lower.match(/^!exibir\s+(\d+)/);

      if (match) {
        page = Number.parseInt(match[1], 10) || 1;
      }

      const stickers = await getStickersByContact(
        sender.contactId
      );

      if (!stickers.length) {
        await sendText(
          sock,
          jid,
          '🤖 Você ainda não criou nenhum sticker.',
          message
        );

        return true;
      }

      const perPage = 5;
      const totalPages = Math.ceil(stickers.length / perPage);

      if (page < 1 || page > totalPages) {
        await sendText(
          sock,
          jid,
          `🤖 Página inválida. Informe um número entre 1 e ${totalPages}.`,
          message
        );

        return true;
      }

      if (page === 1) {
        await sendText(
          sock,
          jid,
          '🤖 Exibição paginada. Use !exibir [número da página], exemplo: !exibir 2.',
          message
        );
      }

      for (const item of stickers.slice(
        (page - 1) * perPage,
        page * perPage
      )) {
        const stickerPath = path.join(
          TEMP_DIR,
          item.file_name
        );

        if (!fs.existsSync(stickerPath)) {
          await sendText(
            sock,
            jid,
            `🤖 O sticker ${item.file_name} não está mais acessível.`,
            message
          );

          continue;
        }

        const audioPath = item.audio_file_name
          ? path.join(TEMP_DIR, item.audio_file_name)
          : null;

        if (audioPath && fs.existsSync(audioPath)) {
          await sendSoundSticker(
            sock,
            jid,
            stickerPath,
            audioPath,
            message
          );
        } else {
          await sock.sendMessage(
            jid,
            {
              sticker: await fsp.readFile(stickerPath),
            },
            {
              quoted: message,
            }
          );
        }
      }

      await sendText(
        sock,
        jid,
        `Página ${page} de ${totalPages}`,
        message
      );
    } catch (error) {
      console.error('Erro ao exibir stickers:', error);

      await sendText(
        sock,
        jid,
        '🤖 Ocorreu um erro ao exibir os stickers. Tente novamente mais tarde.',
        message
      );
    }

    return true;
  }

  return false;
}



async function handleIncomingMessage(sock, message) {
  if (!message.message || message.key.fromMe) return;

  const jid = message.key.remoteJid;

  if (!jid || jid === 'status@broadcast') return;

  const sender = getSender(message);

  const text = getText(message.message);
  const type = getMediaType(message.message);

  // --------------------------------------------------
  // PROTEÇÃO DE SESSÃO POR PARTICIPANTE
  // --------------------------------------------------

  const activeSession = getActiveStickerSession(jid);

  if (
    activeSession &&
    !isStickerSessionOwner(activeSession, message)
  ) {
    // Não responde, não adiciona mídia e não executa comandos.
    // A mensagem de outra pessoa é completamente ignorada.
    return;
  }

  // --------------------------------------------------
  // PROCESSAMENTO DE COMANDOS
  // --------------------------------------------------

  if (
    text &&
    await handleCommand(sock, message, sender, text)
  ) {
    return;
  }

  // --------------------------------------------------
  // STICKER INDIVIDUAL
  // --------------------------------------------------

  const waitingSession = waitingForSticker.get(jid);

  if (waitingSession) {
    // Segurança adicional: somente o dono pode enviar a mídia.
    if (!isStickerSessionOwner(waitingSession, message)) {
      return;
    }

    if (!type) {
      await sendText(
        sock,
        jid,
        '🤖 Envie uma imagem ou vídeo para criar o sticker.',
        message
      );

      return;
    }

    waitingForSticker.delete(jid);

    if (processingChats.has(jid)) return;

    processingChats.add(jid);

    try {
      await processSingleSticker(
        sock,
        message,
        sender
      );
    } catch (error) {
      console.error('Erro ao criar sticker:', error);

      await sendText(
        sock,
        jid,
        `🤖 Erro ao criar o sticker: ${error.message}`,
        message
      );
    } finally {
      processingChats.delete(jid);
    }

    return;
  }

  // --------------------------------------------------
  // MÚLTIPLOS STICKERS
  // --------------------------------------------------

  const multiSession = multiStickerSessions.get(jid);

  if (multiSession && type) {
    // Segurança adicional: somente o dono pode adicionar mídias.
    if (!isStickerSessionOwner(multiSession, message)) {
      return;
    }

    const queue = multiSession.queue;

    const mediaPromise = downloadIncomingMedia(
      sock,
      message
    );

    queue.push({
      message,
      sender,
      mediaType: type,
      mediaPromise,
    });

    await sendText(
      sock,
      jid,
      `📥 Mídia adicionada à fila (${queue.length}). Envie mais ou digite !pronto.`,
      message
    );

    return;
  }
}


// -------------------- Inicialização / reconexão --------------------

let reconnecting = false;

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(
    SESSION_DIR
  );

  let version;

  try {
    const latest = await fetchLatestWaWebVersion();

    version = latest.version;

    console.log(
      `📱 WhatsApp Web versão atual: ${version.join('.')}`
    );
  } catch (error) {
    console.warn(
      'Falha ao consultar versão do WhatsApp Web:',
      error.message
    );

    try {
      const latest = await fetchLatestBaileysVersion();

      if (latest.isLatest) {
        version = latest.version;
      }
    } catch (fallbackError) {
      console.error(
        'Falha ao consultar versão do Baileys:',
        fallbackError.message
      );
    }
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: pino({
      level: process.env.LOG_LEVEL || 'silent',
    }),
    printQRInTerminal: false,
    browser: ['PH Core Bot', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async () => ({
      conversation: '',
    }),
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async update => {
    const {
      connection,
      lastDisconnect,
      qr,
    } = update;

    if (qr) {
      console.log(
        '\n📲 Escaneie o QR Code em WhatsApp > Aparelhos conectados > Conectar aparelho:\n'
      );

      qrcode.generate(qr, {
        small: true,
      });
    }

    if (connection === 'open') {
      reconnecting = false;

      console.log(
        `✅ Bot conectado como ${sock.user?.name || sock.user?.id || 'WhatsApp'}`
      );
    }

    if (connection === 'close' && !reconnecting) {
      const status =
        lastDisconnect?.error?.output?.statusCode;

      const loggedOut =
        status === DisconnectReason.loggedOut;

      console.error(
        'Conexão encerrada:',
        status,
        lastDisconnect?.error?.message || 'sem detalhes'
      );

      if (loggedOut) {
        console.error(
          `❌ Sessão deslogada. Remova a pasta ${SESSION_DIR} e faça novo pareamento.`
        );

        return;
      }

      reconnecting = true;

      setTimeout(() => {
        startBot().catch(err => {
          reconnecting = false;
          console.error('Falha ao reconectar:', err);
        });
      }, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      try {
        await handleIncomingMessage(sock, message);
      } catch (error) {
        console.error(
          'Erro no evento de mensagem:',
          error
        );
      }
    }
  });

  return sock;
}

// -------------------- Inicialização principal --------------------

async function main() {
  for (const key of [
    'DB_HOST',
    'DB_USER',
    'DB_NAME',
  ]) {
    if (!process.env[key]) {
      throw new Error(
        `Variável ${key} não configurada no .env`
      );
    }
  }

  await connectDB();

  await run(FFMPEG, ['-version']);
  await run(FFPROBE, ['-version']);

  installSoundStickerPatch();

  await startBot();
}

process.on('unhandledRejection', reason => {
  console.error('Unhandled rejection:', reason);
});

process.on('uncaughtException', error => {
  console.error('Uncaught exception:', error);
});

process.on('SIGINT', async () => {
  console.log('\nEncerrando bot...');

  try {
    await dbPool?.end();
  } catch {}

  process.exit(0);
});

main().catch(error => {
  console.error('❌ Falha na inicialização:', error);
  process.exit(1);
});
