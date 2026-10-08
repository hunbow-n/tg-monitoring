const byActivity = (a, b) => (b.date || 0) - (a.date || 0) || (a.title || '').localeCompare(b.title || '', 'ru');

function orderedSources(sources, selected, limit, query, folderMatches, pinned = []) {
    const matches = sources.filter(source => folderMatches || (source.title || '').toLocaleLowerCase().includes(query));
    const byId = new Map(matches.map(source => [source.id, source]));
    const pinnedSources = pinned.map(id => byId.get(id)).filter(Boolean);
    const pinnedIds = new Set(pinnedSources.map(source => source.id));
    const chosen = matches.filter(source => !pinnedIds.has(source.id) && selected.has(source.id)).sort(byActivity);
    const other = matches.filter(source => !pinnedIds.has(source.id) && !selected.has(source.id)).sort(byActivity);
    return [...pinnedSources, ...chosen, ...(query ? other : other.slice(0, limit))];
}

export function sourceSections(sources, folders, selected, limit = 50, search = '') {
    const query = search.trim().toLocaleLowerCase();
    const saved = sources.filter(source => source.kind === 'saved');
    // Архивные чаты показываем только в «Архиве», даже если они входят в папку Telegram.
    const archived = sources.filter(source => source.kind !== 'saved' && source.archived);
    const regular = sources.filter(source => source.kind !== 'saved' && !source.archived);
    const definitions = folders.map(folder => ({
        key: String(folder.id),
        title: folder.title,
        pinned: folder.pinned || [],
        sources: regular.filter(source => source.folders?.includes(folder.id))
    }));
    definitions.push({
        key: 'unfiled',
        title: 'Без папки',
        pinned: [],
        sources: regular.filter(source => !source.folders?.length)
    }, {key: 'archive', title: 'Архив', pinned: [], sources: archived});

    const sections = definitions.map(section => {
        const items = orderedSources(section.sources, selected, limit, query, section.title.toLocaleLowerCase().includes(query), section.pinned);
        return {
            ...section,
            total: section.sources.length,
            date: Math.max(0, ...section.sources.map(source => source.date || 0)),
            sources: items
        };
    }).filter(section => section.sources.length);

    const savedItems = orderedSources(saved, selected, limit, query, 'избранное'.includes(query));
    if (savedItems.length) sections.unshift({
        key: 'saved',
        title: 'Избранное',
        total: saved.length,
        date: Math.max(0, ...saved.map(source => source.date || 0)),
        sources: savedItems
    });
    return sections;
}
