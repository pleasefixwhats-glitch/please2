import { useState, useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { 
  Dialog, 
  DialogContent, 
  DialogHeader, 
  DialogTitle, 
  DialogDescription,
  DialogFooter
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { QRCodeSVG } from 'qrcode.react';
import { Paperclip, Send, Loader2, CheckCircle2, XCircle, MessageSquare } from 'lucide-react';
import { WhatsAppStatus, BulkSendUpdate } from '@shared/api';
import { toast } from "sonner";
import { ScrollArea } from "@/components/ui/scroll-area";

interface Lead {
  id: number;
  name: string;
  phone: string;
  phoneUnlocked: boolean;
}

interface WhatsAppModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedLeads: Lead[];
}

export function WhatsAppModal({ open, onOpenChange, selectedLeads }: WhatsAppModalProps) {
    const [status, setStatus] = useState<WhatsAppStatus>({ isReady: false, qr: null });
    const [message, setMessage] = useState('');
    const [file, setFile] = useState<File | null>(null);
    const [isSending, setIsSending] = useState(false);
    const [updates, setUpdates] = useState<Record<string, BulkSendUpdate>>({});
    const socketRef = useRef<Socket | null>(null);

    const unlockedSelectedLeads = selectedLeads.filter(l => l.phoneUnlocked);

    useEffect(() => {
        if (open && !socketRef.current) {
            console.log('Connecting to Socket.io...');
            socketRef.current = io();

            socketRef.current.on('connect', () => {
                console.log('Socket.io connected with ID:', socketRef.current?.id);
                // Trigger WhatsApp initialization ONLY when the modal is opened
                socketRef.current?.emit('whatsapp-init');
            });

            socketRef.current.on('connect_error', (err) => {
                console.error('Socket.io connection error:', err);
                // Try websocket transport if polling fails
                if (socketRef.current && socketRef.current.io.opts.transports.includes('polling')) {
                    console.log('Switching to websocket transport...');
                    socketRef.current.io.opts.transports = ['websocket'];
                }
                toast.error('Connection error. Retrying...');
            });

            socketRef.current.on('whatsapp-status', (newStatus: WhatsAppStatus) => {
                console.log('Received whatsapp-status:', newStatus);
                setStatus(newStatus);
            });

            socketRef.current.on('whatsapp-qr', (qr: string) => {
                console.log('Received whatsapp-qr');
                setStatus(prev => ({ ...prev, qr }));
            });

            socketRef.current.on('bulk-send-status', (update: BulkSendUpdate) => {
                setUpdates(prev => {
                    const next = { ...prev, [update.phone]: update };
                    // We now use bulk-send-completed for final state, but keep this as safety
                    return next;
                });
            });

            socketRef.current.on('bulk-send-completed', ({ total }) => {
                setIsSending(false);
                toast.success(`Bulk sending to ${total} leads completed!`);
            });

            if (unlockedSelectedLeads.length > 0) {
                // Initialize updates state with pending status for all leads
                const initialUpdates: Record<string, BulkSendUpdate> = {};
                unlockedSelectedLeads.forEach(l => {
                    initialUpdates[l.phone] = { phone: l.phone, status: 'pending' as any };
                });
                setUpdates(initialUpdates);
            }
        }

        return () => {
            if (!open && socketRef.current) {
                socketRef.current.disconnect();
                socketRef.current = null;
            }
        };
    }, [open]);

    const handleReset = () => {
        if (socketRef.current) {
            console.log('Requesting WhatsApp reset...');
            setStatus({ isReady: false, qr: null });
            socketRef.current.emit('whatsapp-reset');
            toast.info("Resetting session, please wait for new QR code...");
        }
    };

    const handleLogout = () => {
        if (socketRef.current) {
            console.log('Requesting WhatsApp logout...');
            setStatus({ isReady: false, qr: null });
            socketRef.current.emit('whatsapp-logout');
            toast.info("Logging out...");
        }
    };

    const handleSend = async () => {
        if (!message && !file) {
            toast.error("Please enter a message or attach an image");
            return;
        }

        setIsSending(true);
        setUpdates({});

        const formData = new FormData();
        formData.append('text', message);
        formData.append('leads', JSON.stringify(unlockedSelectedLeads.map(l => ({ phone: l.phone, name: l.name }))));
        if (file) {
            formData.append('media', file);
        }

        try {
            const response = await fetch('/api/whatsapp/bulk-send', {
                method: 'POST',
                body: formData,
            });
            const data = await response.json();
            if (data.success) {
                toast.success("Bulk sending started");
            } else {
                toast.error(data.error || "Failed to start bulk sending");
                setIsSending(false);
            }
        } catch (error) {
            toast.error("Failed to send request");
            setIsSending(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[550px]">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <MessageSquare className="h-5 w-5 text-[#25D366]" />
                        WhatsApp Marketing
                    </DialogTitle>
                    <DialogDescription>
                        {status.isReady 
                            ? `Recipient List: ${unlockedSelectedLeads.length} Unlocked Leads selected.`
                            : "Connect your WhatsApp to start marketing automation."
                        }
                    </DialogDescription>
                </DialogHeader>

                {!status.isReady ? (
                    <div className="flex flex-col items-center justify-center p-6 space-y-4">
                        {status.qr ? (
                            <>
                                <div className="p-4 bg-white rounded-lg border">
                                    <QRCodeSVG value={status.qr} size={256} />
                                </div>
                                <p className="text-sm text-center text-slate-600">
                                    Scan this QR code with your WhatsApp app (Linked Devices)
                                </p>
                            </>
                        ) : (
                            <div className="flex flex-col items-center space-y-2">
                                <Loader2 className="h-8 w-8 animate-spin text-green-500" />
                                <p className="text-sm text-slate-600">Initializing WhatsApp connection...</p>
                            </div>
                        )}
                    </div>
                ) : (
                    <div className="space-y-4 py-4">
                        <div className="space-y-2">
                            <label className="text-sm font-medium">Message</label>
                            <Textarea
                                placeholder="Type your message here..."
                                className="min-h-[120px]"
                                value={message}
                                onChange={(e) => setMessage(e.target.value)}
                                disabled={isSending}
                            />
                        </div>

                        <div className="flex items-center gap-2">
                            <Input
                                type="file"
                                id="media-upload"
                                className="hidden"
                                accept="image/*"
                                onChange={(e) => setFile(e.target.files?.[0] || null)}
                                disabled={isSending}
                            />
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={() => document.getElementById('media-upload')?.click()}
                                disabled={isSending}
                                className="h-9"
                            >
                                <Paperclip className="h-4 w-4 mr-2" />
                                {file ? file.name : 'Attach Image'}
                            </Button>
                            {file && (
                                <Button variant="ghost" size="sm" onClick={() => setFile(null)}>Remove</Button>
                            )}
                        </div>

                        {unlockedSelectedLeads.length > 0 && (
                            <div className="space-y-2">
                                <label className="text-sm font-medium">Recipients Status</label>
                                <ScrollArea className="h-[200px] w-full rounded-md border p-2 bg-slate-50 dark:bg-slate-900 shadow-inner">
                                    <div className="space-y-1">
                                        {unlockedSelectedLeads.map((lead) => {
                                            const update = updates[lead.phone];
                                            const statusText = update?.status || 'pending';

                                            return (
                                                <div key={lead.id} className="flex items-center justify-between p-2 rounded hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">
                                                    <div className="flex flex-col">
                                                        <span className="text-sm font-medium">{lead.name}</span>
                                                        <span className="text-[10px] text-slate-500">{lead.phone}</span>
                                                    </div>
                                                    <div className="flex items-center gap-2">
                                                        {statusText === 'sent' && (
                                                            <div className="flex items-center gap-1 text-green-600 text-[10px] font-bold">
                                                                <CheckCircle2 className="h-4 w-4" />
                                                                SENT
                                                            </div>
                                                        )}
                                                        {statusText === 'failed' && (
                                                            <div className="flex items-center gap-1 text-red-600 text-[10px] font-bold" title={update?.error}>
                                                                <XCircle className="h-4 w-4" />
                                                                NOT SENT
                                                            </div>
                                                        )}
                                                        {statusText === 'pending' && (
                                                            <div className="flex items-center gap-1 text-slate-400 text-[10px] font-bold italic">
                                                                {isSending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                                                                PENDING
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </ScrollArea>
                            </div>
                        )}
                    </div>
                )}

                <DialogFooter className="gap-2 sm:gap-0">
                    <div className="flex w-full justify-between items-center">
                        <div className="flex gap-2">
                            {status.isReady && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="text-xs text-red-500 hover:text-red-600 hover:bg-red-50"
                                    onClick={handleLogout}
                                >
                                    Log Out
                                </Button>
                            )}
                            {!status.isReady && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="text-xs text-red-500 hover:text-red-600 hover:bg-red-50"
                                    onClick={handleReset}
                                >
                                    Reset Connection
                                </Button>
                            )}
                        </div>
                        <div className="flex gap-2">
                            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>Close</Button>
                            {status.isReady && (
                                <Button
                                    className="bg-[#25D366] hover:bg-[#128C7E] text-white"
                                    size="sm"
                                    onClick={handleSend}
                                    disabled={isSending || unlockedSelectedLeads.length === 0}
                                >
                                    <Send className="h-4 w-4 mr-2" />
                                    {isSending ? 'Sending...' : 'Send Bulk Message'}
                                </Button>
                            )}
                        </div>
                    </div>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
