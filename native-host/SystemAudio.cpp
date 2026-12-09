// Build from a Visual Studio x64 tools prompt:
// cl /std:c++17 /EHsc /O2 /MT SystemAudio.cpp ole32.lib /Fe:SystemAudio.exe
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <wrl/client.h>
#include <cstdio>
#include <io.h>
#include <fcntl.h>
#include <stdexcept>

using Microsoft::WRL::ComPtr;

static void check(HRESULT result, const char* operation) {
    if (FAILED(result)) {
        std::fprintf(stderr, "%s (0x%08lx)\n", operation, static_cast<unsigned long>(result));
        throw std::runtime_error(operation);
    }
}

static bool writeSamples(const BYTE* bytes, UINT32 frames, bool silent) {
    static const short zeros[1600] = {};
    while (frames) {
        const UINT32 count = frames > 1600 ? 1600 : frames;
        const void* data = silent ? static_cast<const void*>(zeros) : bytes;
        if (std::fwrite(data, sizeof(short), count, stdout) != count) return false;
        if (!silent) bytes += count * sizeof(short);
        frames -= count;
    }
    return true;
}

static void capture() {
    ComPtr<IMMDeviceEnumerator> devices;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                           IID_PPV_ARGS(&devices)), "Open Windows audio");
    ComPtr<IMMDevice> device;
    check(devices->GetDefaultAudioEndpoint(eRender, eMultimedia, &device), "Open default playback device");
    ComPtr<IAudioClient> audio;
    check(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                           reinterpret_cast<void**>(audio.GetAddressOf())), "Open playback audio client");
    WAVEFORMATEX format = { WAVE_FORMAT_PCM, 1, 16000, 32000, 2, 16, 0 };
    DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                  AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    check(audio->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 1000000, 0, &format, nullptr),
          "Initialize 16 kHz playback capture");
    ComPtr<IAudioCaptureClient> reader;
    check(audio->GetService(IID_PPV_ARGS(&reader)), "Open loopback reader");
    check(audio->Start(), "Start loopback audio");
    ULONGLONG lastPacket = GetTickCount64();
    for (;;) {
        UINT32 available = 0;
        check(reader->GetNextPacketSize(&available), "Read playback device");
        if (!available) {
            // Idle rendering endpoints can stop delivering packets altogether.
            // Keep speech endpoint detection ticking through those silent periods.
            if (GetTickCount64() - lastPacket >= 100) {
                if (!writeSamples(nullptr, 1600, true)) break;
                lastPacket = GetTickCount64();
            }
            Sleep(5);
            continue;
        }
        BYTE* data = nullptr;
        UINT32 frames = 0;
        DWORD packetFlags = 0;
        check(reader->GetBuffer(&data, &frames, &packetFlags, nullptr, nullptr), "Get loopback samples");
        bool written = writeSamples(data, frames, (packetFlags & AUDCLNT_BUFFERFLAGS_SILENT) != 0);
        check(reader->ReleaseBuffer(frames), "Release loopback samples");
        if (!written) break;
        lastPacket = GetTickCount64();
    }
    audio->Stop();
}

int main() {
    _setmode(_fileno(stdout), _O_BINARY);
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 1;
    int result = 0;
    try { capture(); } catch (const std::exception&) { result = 1; }
    CoUninitialize();
    return result;
}
