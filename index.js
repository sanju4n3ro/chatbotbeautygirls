global.crypto = require('crypto');

const qrcode = require('qrcode-terminal');
const fs = require('fs');
const axios = require('axios');
const pino = require('pino');
const express = require('express');
const app = express();

app.use(express.json());

const logger = pino({
  level: 'trace',
  transport: {
    target: 'pino-pretty',
    options: { colorize: true }
  }
});

const { makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason } = require('@whiskeysockets/baileys');

const estados = new Map(); // 🧠 Almacena progreso de usuarios

let globalSock = null;

// ✅ Método para exponer el socket de WhatsApp al servidor Express
function setSocket(sock) {
  globalSock = sock;
}

// 🛠️ Ruta que recibe POST desde Spring Boot y envía mensaje por WhatsApp
app.post('/api/whatsapp/send', async (req, res) => {
  const { telefono, mensaje } = req.body;

  if (!telefono || !mensaje) {
    return res.status(400).json({ error: 'Faltan parámetros: teléfono o mensaje' });
  }

  try {
    const jid = `${telefono}@s.whatsapp.net`;

    if (!globalSock) {
      throw new Error("Socket de WhatsApp no conectado");
    }

    await globalSock.sendMessage(jid, { text: mensaje });
    res.status(200).json({ status: 'Mensaje enviado' });
  } catch (err) {
    console.error('❌ Error al enviar mensaje:', err.message);
    res.status(500).json({ error: 'Error al enviar el mensaje' });
  }
});

// 🚀 Inicia el servidor REST
const PORT = 3000;
app.listen(PORT, () => {
  console.log(`🚀 API de WhatsApp escuchando en http://localhost:${PORT}`);
});

function formatearHora12h(hora24) {
  if (!hora24) return '';
  const [hh, mm] = hora24.split(':');
  const hora = parseInt(hh, 10);
  const ampm = hora >= 12 ? 'PM' : 'AM';
  const hora12 = hora % 12 === 0 ? 12 : hora % 12;
  return `${hora12}:${mm} ${ampm}`;
}

function convertirHoraA24h(horaTexto) {
  if (!horaTexto) return null;

  horaTexto = horaTexto.trim().toUpperCase();

  // 🔹 Si el usuario escribe solo "5", "05", "17", etc. → asumimos minutos ":00"
  const soloHora = horaTexto.match(/^(\d{1,2})$/);
  if (soloHora) {
    const hh = parseInt(soloHora[1], 10);
    if (hh >= 0 && hh < 24) {
      return `${hh.toString().padStart(2, '0')}:00`;
    }
  }

  // 🔹 Si el usuario escribe "5PM", "5 PM", "11AM", etc.
  const match12SinMin = horaTexto.match(/^(\d{1,2})\s*(AM|PM)$/);
  if (match12SinMin) {
    let hora = parseInt(match12SinMin[1], 10);
    const ampm = match12SinMin[2];

    if (ampm === 'PM' && hora !== 12) hora += 12;
    if (ampm === 'AM' && hora === 12) hora = 0;

    return `${hora.toString().padStart(2, '0')}:00`;
  }

  // 🔹 Si el usuario escribe "4:00 PM", "11:30 am", etc.
  const match12 = horaTexto.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/);
  if (match12) {
    let hora = parseInt(match12[1], 10);
    const minutos = match12[2] ? match12[2] : '00';
    const ampm = match12[3];

    if (ampm === 'PM' && hora !== 12) hora += 12;
    if (ampm === 'AM' && hora === 12) hora = 0;

    return `${hora.toString().padStart(2, '0')}:${minutos.padStart(2, '0')}`;
  }

  // 🔹 Si el usuario escribe "16:00", "9:30", etc. → formato 24h
  const match24 = horaTexto.match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (match24) {
    const hh = parseInt(match24[1], 10);
    const mm = match24[2] ? parseInt(match24[2], 10) : 0;
    if (hh >= 0 && hh < 24 && mm >= 0 && mm < 60) {
      return `${hh.toString().padStart(2, '0')}:${mm.toString().padStart(2, '0')}`;
    }
  }

  return null; // ❌ No coincide con ningún formato válido
}


// 📲 Función para conectar el bot de WhatsApp
async function connectBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
  });

  // 🔗 Guardamos socket global
  setSocket(sock);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      qrcode.generate(qr, { small: true });
      console.log('📱 Escanea el código QR para conectar');
    }

    if (connection === 'close' && lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
      connectBot(); // Reintenta conexión
    }

    if (connection === 'open') {
      console.log('✅ Bot conectado con éxito a WhatsApp');
    }
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    if (msg.key.remoteJid.endsWith('@g.us')) return; // Ignora grupos

    const jid = msg.key.remoteJid;
    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
    const estado = estados.get(jid);

    if (text.toLowerCase().trim() === 'cancelar') {
      if (estado) {
        clearTimeout(estado.timeout);
        estados.delete(jid);
      }
      await sock.sendMessage(jid, {
        text: '❌ Proceso cancelado. Escribe "cita" para comenzar de nuevo.'
      });
      return;
    }

    if (!estado) {
      if (text.toLowerCase().includes('cita')) {
        const timeout = setTimeout(async () => {
          const est = estados.get(jid);
          if (est) {
            clearTimeout(est.timeout);
            estados.delete(jid);
            await sock.sendMessage(jid, { text: '⌛ Tiempo agotado. Escribe "cita" para comenzar de nuevo.' });
          }
        }, 10 * 60 * 1000);

        estados.set(jid, { paso: 1, timeout });

        await sock.sendMessage(jid, {
          text: '📅 Ingresa la *fecha* de tu cita (YYYY-MM-DD):'
        });
      }
      return;
    }

    // 🔄 Flujo de agendamiento por pasos
    switch (estado.paso) {
  case 1:
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return await sock.sendMessage(jid, { text: '❌ Fecha inválida. Usa formato YYYY-MM-DD.' });
  }

  try {
    const fecha = text.trim();
    const { data } = await axios.get(`http://localhost:8080/api/horarios/${fecha}`);
    const horariosDisponibles = data.filter(h => h.disponible);

    if (horariosDisponibles.length === 0) {
      return await sock.sendMessage(jid, {
        text: '📛 No hay horarios disponibles para esa fecha. Ingresa otra fecha (YYYY-MM-DD):',
      });
    }

    // 🕒 Convertir todos los horarios a formato 12h
  const listaHorarios = horariosDisponibles
  .map(h => `🕓 ${formatearHora12h(h.hora)}`)
  .join('\n');


    estado.fecha = fecha;
    estado.horarios = horariosDisponibles;
    estado.paso = 2;

    await sock.sendMessage(jid, {
      text:
        `⏰ Horarios disponibles para *${fecha}*:\n` +
        `🕓 ${listaHorarios}\n\n` +
        `Escribe la hora que deseas (usa 12h con AM/PM o 24h, ej: 4:00 PM o 16:00):
`
    });

  } catch (e) {
    console.error('❌ Error consultando horarios:', e.message);
    await sock.sendMessage(jid, { text: '❌ No se pudo consultar los horarios. Intenta más tarde.' });
    clearTimeout(estado.timeout);
    estados.delete(jid);
  }
  break;


     case 2:
  const horaConvertida = convertirHoraA24h(text);
  if (!horaConvertida) {
    return await sock.sendMessage(jid, {
      text: '❌ Hora inválida. Usa formato 12h (ej: 4:30 PM) o 24h (ej: 16:30).'
    });
  }

  // Normaliza los formatos para comparar sin segundos
const horaDisponible = estado.horarios.find(h => {
  const horaApi = h.hora.slice(0, 5); // "17:00:00" -> "17:00"
  return horaApi === horaConvertida;
});


  if (!horaDisponible) {
  return await sock.sendMessage(jid, {
    text: `❌ No hay disponibilidad para esa hora (${horaConvertida}).\n` +
          `Intenta otra (ej: 4:00 PM o 16:00).`
  });
}


  estado.hora = horaConvertida;
  estado.paso = 3;
  await sock.sendMessage(jid, { text: '💅 ¿Qué servicio deseas? (Ej: Manicura, Pedicura, Acrílico):' });
  break;


      case 3:
        estado.servicio = text.trim();
        estado.paso = 4;
        await sock.sendMessage(jid, { text: '👤 Ingresa tu *nombre completo*:' });
        break;

      case 4:
        estado.nombre = text.trim();
        const telefono = jid.split('@')[0];

        const cita = {
          nombre: estado.nombre,
          telefono,
          servicio: estado.servicio,
          fecha: estado.fecha,
          hora: estado.hora,
        };

        try {
          await axios.post('http://localhost:8080/api/citas', cita);
        } catch (e) {
          console.error('❌ Error al guardar cita:', e.message);
          await sock.sendMessage(jid, { text: '❌ Ocurrió un error al guardar la cita. Intenta de nuevo.' });
        } finally {
          clearTimeout(estado.timeout);
          estados.delete(jid);
        }
        break;

      default:
        clearTimeout(estado.timeout);
        estados.delete(jid);
        await sock.sendMessage(jid, { text: '❌ Algo salió mal. Escribe "cita" para comenzar de nuevo.' });
    }
  });
}
// 🔌 Conectar el bot
connectBot();
