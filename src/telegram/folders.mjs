import {getPeerId} from 'telegram/Utils.js';

const peerIds = peers => new Set((peers || []).map(peer => getPeerId(peer)));
const folderTitle = filter => filter.title?.text?.trim() || `Папка ${filter.id}`;

function isMuted(dialog, now) {
    const muteUntil = Number(dialog.dialog?.notifySettings?.muteUntil || 0);
    return muteUntil > Math.floor(now / 1000);
}

function isUnread(dialog) {
    return dialog.unreadCount > 0 || dialog.unreadMentionsCount > 0 || !!dialog.dialog?.unreadMark;
}

export function dialogFolders(filters, dialogs, now = Date.now()) {
    const usable = (filters || []).filter(filter => filter.className === 'DialogFilter' || filter.className === 'DialogFilterChatlist');
    const folders = usable.map(filter => ({
        id: filter.id,
        title: folderTitle(filter),
        pinned: (filter.pinnedPeers || []).map(peer => getPeerId(peer))
    }));
    const memberships = new Map([...dialogs].map(([id]) => [id, []]));

    for (const filter of usable) {
        const included = peerIds([...(filter.pinnedPeers || []), ...(filter.includePeers || [])]);
        const excluded = peerIds(filter.excludePeers);
        for (const [id, dialog] of dialogs) {
            if (excluded.has(id)) continue;
            if (included.has(id)) {
                memberships.get(id)?.push(filter.id);
                continue;
            }
            let matches = false;
            if (filter.className === 'DialogFilter') {
                const broadcast = dialog.isChannel && !!dialog.entity?.broadcast;
                matches ||= !!filter.groups && (dialog.isGroup || (dialog.isChannel && !broadcast));
                matches ||= !!filter.broadcasts && broadcast;
                matches ||= !!filter.bots && dialog.isUser && !!dialog.entity?.bot;
                matches ||= !!filter.contacts && dialog.isUser && !dialog.entity?.bot && !dialog.entity?.self && !!dialog.entity?.contact;
                matches ||= !!filter.nonContacts && dialog.isUser && !dialog.entity?.bot && !dialog.entity?.self && !dialog.entity?.contact;
                if (filter.excludeArchived && dialog.archived) matches = false;
                if (filter.excludeRead && !isUnread(dialog)) matches = false;
                if (filter.excludeMuted && isMuted(dialog, now)) matches = false;
            }
            if (matches) memberships.get(id)?.push(filter.id);
        }
    }
    return {folders, memberships};
}

export function readableDialogs(dialogs) {
    return [...dialogs].filter(([, dialog]) => dialog.isUser || dialog.isGroup || dialog.isChannel);
}
