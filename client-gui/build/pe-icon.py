"""在 Windows PE 中写入图标与中文程序属性，保留清单等其他资源。"""
import re
import struct


def version_resource(version):
    """用项目版本和明确的字段生成唯一的简体中文版本资源。"""
    if not isinstance(version, str) or not re.fullmatch(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)', version):
        raise ValueError('Windows 版本号必须为三段数字')
    major, minor, revision = map(int, version.split('.'))
    if any(value > 65535 for value in (major, minor, revision)):
        raise ValueError('Windows 版本号每段不能超过 65535')

    def block(key, value=b'', children=(), text=False):
        data = bytearray(6)
        data.extend((key + '\0').encode('utf-16le'))
        data.extend(b'\0' * (-len(data) % 4))
        data.extend(value)
        for child in children:
            data.extend(b'\0' * (-len(data) % 4))
            data.extend(child)
        size = len(value) // 2 if text else len(value)
        struct.pack_into('<HHH', data, 0, len(data), size, int(text))
        return bytes(data)

    values = {
        'CompanyName': '',
        'FileDescription': '',
        'FileVersion': version,
        'InternalName': 'HMengine-Flow',
        'LegalCopyright': 'Hazx',
        'OriginalFilename': '',
        'ProductName': 'HMengine-Flow',
        'ProductVersion': version,
    }
    strings = [block(key, (value + '\0').encode('utf-16le'), text=True) for key, value in values.items()]
    table = block('080404B0', children=strings, text=True)
    string_info = block('StringFileInfo', children=[table], text=True)
    translation = block('Translation', struct.pack('<HH', 0x0804, 1200))
    var_info = block('VarFileInfo', children=[translation], text=True)
    # Windows 固定版本使用四个 WORD，末位保留为 0；显示字符串保持 x.x.x。
    version_ms, version_ls = (major << 16) | minor, revision << 16
    fixed = struct.pack('<13I', 0xFEEF04BD, 0x10000, version_ms, version_ls,
                        version_ms, version_ls, 0x3F, 0, 0x40004, 1, 0, 0, 0)
    return block('VS_VERSION_INFO', fixed, [string_info, var_info])


def replace_icon(executable, ico, version=None):
    version_blob = version_resource(version) if version is not None else None
    data = bytearray(executable)
    u16 = lambda offset: struct.unpack_from('<H', data, offset)[0]
    u32 = lambda offset: struct.unpack_from('<I', data, offset)[0]
    put32 = lambda offset, value: struct.pack_into('<I', data, offset, value)
    pe = u32(0x3c)
    if data[pe:pe+4] != b'PE\0\0':
        raise ValueError('不是 PE 文件')
    count, optional_size = u16(pe+6), u16(pe+20)
    opt, section_table = pe + 24, pe + 24 + optional_size
    directories = opt + (112 if u16(opt) == 0x20b else 96)
    alignment, file_alignment = u32(opt+32), u32(opt+36)
    sections = [section_table+i*40 for i in range(count)]
    first_raw = min(u32(s+20) for s in sections if u32(s+20))
    if section_table + (count+1)*40 > first_raw:
        growth = ((40 + file_alignment - 1)//file_alignment)*file_alignment
        # 扩大文件头，节区 RVA 保持不变，只移动文件偏移。
        debug_rva, debug_size = u32(directories+48), u32(directories+52)
        data[first_raw:first_raw] = b'\0'*growth
        for s in sections:
            for field in (20,24,28):
                if u32(s+field) >= first_raw: put32(s+field,u32(s+field)+growth)
        if u32(pe+12) >= first_raw: put32(pe+12,u32(pe+12)+growth)
        put32(opt+60,u32(opt+60)+growth)
        if debug_rva:
            for s in sections:
                if u32(s+12) <= debug_rva < u32(s+12)+max(u32(s+8),u32(s+16)):
                    debug_offset=u32(s+20)+debug_rva-u32(s+12)
                    for start in range(debug_offset, debug_offset+debug_size,28):
                        if u32(start+24) >= first_raw: put32(start+24,u32(start+24)+growth)
                    break
    def offset(rva):
        for s in sections:
            start = u32(s+12)
            if start <= rva < start + max(u32(s+8), u32(s+16)):
                return u32(s+20) + rva-start
        raise ValueError('PE 资源 RVA 无效')
    resource_rva = u32(directories+16)
    base = offset(resource_rva)
    def read_tree(pos):
        here = base+pos
        result = {}
        for i in range(u16(here+12)+u16(here+14)):
            key, value = struct.unpack_from('<II', data, here+16+i*8)
            if key & 0x80000000:
                text = base + (key & 0x7fffffff)
                key = bytes(data[text+2:text+2+u16(text)*2]).decode('utf-16le')
            if value & 0x80000000:
                result[key] = read_tree(value & 0x7fffffff)
            else:
                leaf = base+value
                rva, size, codepage, _ = struct.unpack_from('<IIII', data, leaf)
                result[key] = (bytes(data[offset(rva):offset(rva)+size]), codepage)
        return result
    tree = read_tree(0)
    if version_blob is not None:
        # 丢弃上游所有版本 ID/语言，避免保留其他语言下的上游属性。
        tree[16] = {1: {0x0804: (version_blob, 1200)}}
    total = struct.unpack_from('<H', ico, 4)[0]
    tree[3] = {}
    groups = []
    for i in range(total):
        entry = ico[6+i*16:22+i*16]
        width,height,colors,reserved,planes,bits,size,start = struct.unpack('<BBBBHHII', entry)
        tree[3][i+1] = {1033: (ico[start:start+size], 0)}
        groups.append(struct.pack('<BBBBHHIH', width,height,colors,reserved,planes,bits,size,i+1))
    tree[14] = {1:{1033:(struct.pack('<HHH',0,1,total)+b''.join(groups),0)}}
    align = lambda n, a: (n+a-1)//a*a
    section_rva = align(max(u32(s+12)+max(u32(s+8),u32(s+16)) for s in sections), alignment)
    output = bytearray()
    def allocate(size):
        start = len(output); output.extend(b'\0'*size); return start
    def write_tree(node):
        while len(output)%4: allocate(1)
        named = sorted((k for k in node if isinstance(k,str)))
        numbered = sorted(k for k in node if isinstance(k,int))
        keys = named+numbered
        here = allocate(16+8*len(keys))
        struct.pack_into('<HH', output, here+12, len(named),len(numbered))
        for i,key in enumerate(keys):
            if isinstance(key,str):
                encoded=key.encode('utf-16le'); key_offset=allocate(2+len(encoded))
                struct.pack_into('<H',output,key_offset,len(encoded)//2); output[key_offset+2:key_offset+2+len(encoded)]=encoded
                key_value=key_offset | 0x80000000
            else:
                key_value=key
            value=node[key]
            if isinstance(value,dict):
                position=write_tree(value) | 0x80000000
            else:
                while len(output)%4: allocate(1)
                position=allocate(16); blob,codepage=value
                start=allocate(len(blob)); output[start:start+len(blob)]=blob
                struct.pack_into('<IIII',output,position,section_rva+start,len(blob),codepage,0)
            struct.pack_into('<II',output,here+16+i*8,key_value,position)
        return here
    write_tree(tree)
    raw=align(len(data),file_alignment); raw_size=align(len(output),file_alignment)
    data.extend(b'\0'*(raw-len(data))); data.extend(output); data.extend(b'\0'*(raw_size-len(output)))
    header=section_table+count*40
    data[header:header+40]=b'\0'*40
    data[header:header+8]=b'.hficon\0'
    struct.pack_into('<IIII',data,header+8,len(output),section_rva,raw_size,raw)
    put32(header+36,0x40000040)
    struct.pack_into('<H',data,pe+6,count+1)
    put32(opt+56,align(section_rva+len(output),alignment)); put32(opt+64,0)
    put32(directories+16,section_rva); put32(directories+20,len(output))
    # 修改资源后原来的 Authenticode 签名失效，不保留安全目录入口。
    put32(directories+32,0); put32(directories+36,0)
    return bytes(data)
