import { useEffect, useState } from 'react';
import Modal from './Modal';
import {
  getActiveConfirmRequest,
  resolveActiveConfirm,
  subscribeConfirmDialog,
  type ConfirmRequest
} from '../lib/confirmDialog';

export interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  message,
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
  onConfirm,
  onCancel
}: ConfirmDialogProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel]);

  return (
    <Modal title={title} onClose={onCancel}>
      <div className="confirm-dialog-body">
        <p className="confirm-dialog-message">{message}</p>
        <div className="confirm-dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            {cancelText}
          </button>
          <button
            type="button"
            className={danger ? 'btn btn-danger' : 'btn'}
            onClick={onConfirm}
            autoFocus
          >
            {confirmText}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function ConfirmDialogHost() {
  const [request, setRequest] = useState<ConfirmRequest | null>(() => getActiveConfirmRequest());

  useEffect(() => subscribeConfirmDialog(setRequest), []);

  if (!request) return null;

  return (
    <ConfirmDialog
      title={request.title}
      message={request.message}
      confirmText={request.confirmText}
      cancelText={request.cancelText}
      danger={request.danger}
      onConfirm={() => resolveActiveConfirm(true)}
      onCancel={() => resolveActiveConfirm(false)}
    />
  );
}

export default ConfirmDialog;
