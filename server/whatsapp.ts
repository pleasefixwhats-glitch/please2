import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    WASocket,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import { Server as SocketServer } from 'socket.io';
import pino from 'pino';
import fs from 'node:fs';
import { WhatsAppStatus, BulkSendUpdate } from '../shared/api';

const logger = pino({ level: 'debug' });

export class WhatsAppManager {
    private static instance: WhatsAppManager | null = null;
    private sock: WASocket | null = null;
    private io: SocketServer | null = null;
    private qr: string | null = null;
    private isReady: boolean = false;
    private authFolder = 'auth_info_baileys';
    private isInitializing: boolean = false;
    private messages: Record<string, any[]> = {};
    private storeFile = 'baileys_store.json';

    private constructor(io: SocketServer) {
        this.io = io;
        console.log('WhatsAppManager instance created');

        try {
            if (fs.existsSync(this.storeFile)) {
                this.messages = JSON.parse(fs.readFileSync(this.storeFile, 'utf-8'));
            }
        } catch (e) {
            console.log('No store file found or invalid JSON, starting fresh');
        }

        setInterval(() => {
            try {
                fs.writeFileSync(this.storeFile, JSON.stringify(this.messages));
            } catch (e) {
                console.error('Failed to save store:', e);
            }
        }, 10_000);

        this.setupSocketHandlers();
    }

    private setupSocketHandlers() {
        this.io?.on('connection', (socket) => {
            console.log('Socket client connected, ID:', socket.id);
            socket.emit('whatsapp-status', this.getStatus());

            socket.on('get-chat-history', (phone: string) => {
                const jid = this.formatJid(phone);
                const history = this.messages[jid] || [];
                console.log(`Sending history for ${phone}: ${history.length} messages`);
                socket.emit('chat-history', { phone, messages: history });
            });

            socket.on('whatsapp-init', () => {
                console.log('WhatsApp initialization requested via socket');
                this.init();
            });

            socket.on('whatsapp-reset', () => {
                console.log('WhatsApp reset requested via socket');
                this.reset();
            });
        });
    }

    private formatJid(phone: string) {
        let id = phone.replace(/\D/g, '');
        if (!id.endsWith('@s.whatsapp.net')) {
            id += '@s.whatsapp.net';
        }
        return id;
    }

    public static getInstance(io?: SocketServer): WhatsAppManager {
        const globalInstance = global as any;
        if (!globalInstance.whatsappManager) {
            if (!io) throw new Error('WhatsAppManager needs a SocketServer instance for initialization');
            globalInstance.whatsappManager = new WhatsAppManager(io);
        } else if (io) {
            // Refresh io if needed
            globalInstance.whatsappManager.io = io;
            globalInstance.whatsappManager.setupSocketHandlers();
            console.log('WhatsAppManager instance refreshed');
        }
        return globalInstance.whatsappManager;
    }

    public async reset() {
        console.log('--- RESETTING WHATSAPP SESSION ---');
        try {
            this.isReady = false;
            this.qr = null;
            this.isInitializing = false;

            if (this.sock) {
                console.log('Ending existing socket...');
                try {
                    this.sock.ev.removeAllListeners('connection.update');
                    this.sock.ev.removeAllListeners('creds.update');
                    this.sock.end(undefined);
                } catch (e) {
                    console.error('Error ending socket during reset:', e);
                }
                this.sock = null;
            }

            // Small delay to ensure files are released
            await new Promise(resolve => setTimeout(resolve, 1000));

            console.log('Clearing auth folder...');
            try {
                if (fs.existsSync(this.authFolder)) {
                    fs.rmSync(this.authFolder, { recursive: true, force: true });
                    console.log('Auth folder cleared successfully');
                }
            } catch (e) {
                console.error('Error clearing auth folder:', e);
            }

            this.io?.emit('whatsapp-status', this.getStatus());
            console.log('Triggering fresh init after reset...');
            await this.init();
        } catch (error) {
            console.error('Critical error during reset:', error);
            this.isInitializing = false;
        }
    }

    async init() {
        if (this.isInitializing) return;
        if (this.isReady) {
            console.log('WhatsApp already connected');
            this.io?.emit('whatsapp-status', this.getStatus());
            return;
        }
        this.isInitializing = true;

        try {
            if (this.sock) {
                console.log('--- CLOSING PREVIOUS WHATSAPP SOCKET ---');
                try {
                    this.sock.ev.removeAllListeners('connection.update');
                    this.sock.ev.removeAllListeners('creds.update');
                    this.sock.end(undefined);
                } catch (e) {
                    console.error('Error closing old socket:', e);
                }
            }

        console.log('--- Initializing WhatsApp Socket ---');
        this.io?.emit('whatsapp-status', this.getStatus());
        const { state, saveCreds } = await useMultiFileAuthState(this.authFolder);
            const { version, isLatest } = await fetchLatestBaileysVersion();
            console.log(`Using WA version: ${version.join('.')}, isLatest: ${isLatest}`);

            this.sock = makeWASocket({
                version,
                auth: state,
                logger: logger as any,
                browser: ['Ubuntu', 'Chrome', '120.0.6099.129'],
            });

            this.sock.ev.on('creds.update', () => {
                console.log('--- CREDS UPDATED, SAVING... ---');
                saveCreds();
            });

            this.sock.ev.on('messages.upsert', ({ messages, type }) => {
                if (type === 'notify') {
                    for (const msg of messages) {
                        const jid = msg.key.remoteJid;
                        if (!jid) continue;
                        if (!this.messages[jid]) this.messages[jid] = [];
                        this.messages[jid].push(msg);
                        if (this.messages[jid].length > 50) this.messages[jid].shift();

                        // Notify client if they are viewing this chat
                        this.io?.emit('new-message', { jid, message: msg });
                    }
                }
            });

            this.sock.ev.on('messaging-history.set', ({ chats, contacts, messages, isLatest }) => {
                console.log(`Received history sync: ${messages.length} messages`);
                for (const msg of messages) {
                    const jid = msg.key.remoteJid;
                    if (!jid) continue;
                    if (!this.messages[jid]) this.messages[jid] = [];
                    // Check if message already exists
                    if (!this.messages[jid].find(m => m.key.id === msg.key.id)) {
                        this.messages[jid].push(msg);
                    }
                }
            });

            this.sock.ev.on('connection.update', (update) => {
                const { connection, lastDisconnect, qr } = update;

                if (qr) {
                    console.log('--- NEW QR CODE GENERATED, emitting to socket ---');
                    this.qr = qr;
                    this.io?.emit('whatsapp-qr', qr);
                    this.io?.emit('whatsapp-status', this.getStatus());
                }

                if (connection === 'close') {
                    const error = (lastDisconnect?.error as Boom);
                    const statusCode = error?.output?.statusCode;
                    const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                    console.log(`WhatsApp CLOSED. Msg: ${error?.message}, Status: ${statusCode}, Reconnecting: ${shouldReconnect}`);

                    if (statusCode === 401) {
                        console.log('Unauthorized (401), triggering reset...');
                        // Use setImmediate or process.nextTick to avoid recursion issues in event emitter
                        setImmediate(() => this.reset());
                        return;
                    }

                    this.isReady = false;
                    this.qr = null;
                    this.isInitializing = false;
                    this.io?.emit('whatsapp-status', this.getStatus());

                    if (shouldReconnect) {
                        const delay = statusCode === 405 ? 30000 : 10000;
                        console.log(`Scheduling reconnect in ${delay/1000}s...`);
                        setTimeout(() => this.init(), delay);
                    }
                } else if (connection === 'open') {
                    console.log('WhatsApp connection OPENED successfully');
                    this.isReady = true;
                    this.qr = null;
                    this.isInitializing = false;
                    this.io?.emit('whatsapp-status', this.getStatus());
                }
            });
        } catch (error) {
            console.error('Failed to initialize WhatsApp socket:', error);
            this.isInitializing = false;
            setTimeout(() => this.init(), 10000);
        }
    }

    async sendMessage(phoneNumber: string, text: string, media?: { buffer: Buffer, mimetype: string }) {
        if (!this.sock || !this.isReady) throw new Error('WhatsApp not ready');
        
        let id = phoneNumber.replace(/\D/g, '');
        if (!id.endsWith('@s.whatsapp.net')) {
            id += '@s.whatsapp.net';
        }
        
        if (media) {
            const isImage = media.mimetype.startsWith('image/');
            const isVideo = media.mimetype.startsWith('video/');
            
            if (isImage) {
                return await this.sock.sendMessage(id, { image: media.buffer, caption: text });
            } else if (isVideo) {
                return await this.sock.sendMessage(id, { video: media.buffer, caption: text });
            }
        }
        
        return await this.sock.sendMessage(id, { text });
    }

    async bulkSend(leads: { phone: string }[], message: string, media?: { buffer: Buffer, mimetype: string }) {
        for (const lead of leads) {
            try {
                // Random delay 3-5 seconds
                const delay = Math.floor(Math.random() * 2000) + 3000;
                await new Promise(resolve => setTimeout(resolve, delay));
                
                await this.sendMessage(lead.phone, message, media);
                this.io?.emit('bulk-send-status', { phone: lead.phone, status: 'sent' } as BulkSendUpdate);
            } catch (error) {
                console.error(`Failed to send to ${lead.phone}:`, error);
                this.io?.emit('bulk-send-status', { phone: lead.phone, status: 'failed', error: String(error) } as BulkSendUpdate);
            }
        }
        console.log('--- BULK SEND COMPLETED ---');
        this.io?.emit('bulk-send-completed', { total: leads.length });
    }

    getStatus(): WhatsAppStatus {
        return {
            isReady: this.isReady,
            qr: this.qr
        };
    }

    getSocket() {
        return this.sock;
    }
}
