import AVFoundation
import UIKit
import Capacitor

/// `StitchScan`: the pairing QR code, scanned with the camera (Android uses Google's code scanner instead).
/// `scan({ accent?, title?, hint? })` resolves `{ value }`, or rejects with CANCELED when closed.
@objc(StitchScanPlugin)
public class StitchScanPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "StitchScanPlugin"
    public let jsName = "StitchScan"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise)
    ]

    @objc func scan(_ call: CAPPluginCall) {
        let accent = UIColor(hex: call.string("accent") ?? "") ?? UIColor(red: 1, green: 0.48, blue: 0.35, alpha: 1)
        let title = call.string("title") ?? "Scan the code on your PC"
        let hint = call.string("hint") ?? "In Stitch on your PC: Settings → Phone → Pair a phone"
        let present = {
            DispatchQueue.main.async {
                guard let host = self.bridge?.viewController else { return call.reject("No screen to show the camera on") }
                let vc = ScannerViewController(accent: accent, title: title, hint: hint) { value in
                    if let v = value { call.resolve(["value": v]) } else { call.reject("Scan canceled", DeviceError.canceledCode) }
                }
                vc.modalPresentationStyle = .fullScreen
                vc.modalTransitionStyle = .crossDissolve
                host.present(vc, animated: true)
            }
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: present()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { ok in
                if ok { present() } else { call.reject("Stitch needs the camera to scan the code — or enter the 6-digit code instead.", "PERMISSION") }
            }
        default:
            call.reject("Camera access is off for Stitch (Settings → Stitch → Camera). Or enter the 6-digit code instead.", "PERMISSION")
        }
    }
}

final class ScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let session = AVCaptureSession()
    private let accent: UIColor
    private let titleText: String
    private let hintText: String
    private let finish: (String?) -> Void
    private var done = false
    private let frameLayer = CAShapeLayer()
    private let cornerLayer = CAShapeLayer()
    private let dim = CAShapeLayer()
    private var preview: AVCaptureVideoPreviewLayer?
    private let sessionQueue = DispatchQueue(label: "stitch.scan")

    init(accent: UIColor, title: String, hint: String, finish: @escaping (String?) -> Void) {
        self.accent = accent
        self.titleText = title
        self.hintText = hint
        self.finish = finish
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = StitchBridgeViewController.background

        if let cam = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: cam), session.canAddInput(input) {
            session.addInput(input)
            let output = AVCaptureMetadataOutput()
            if session.canAddOutput(output) {
                session.addOutput(output)
                output.setMetadataObjectsDelegate(self, queue: .main)
                output.metadataObjectTypes = [.qr]
            }
            let layer = AVCaptureVideoPreviewLayer(session: session)
            layer.videoGravity = .resizeAspectFill
            view.layer.addSublayer(layer)
            preview = layer
        }

        dim.fillRule = .evenOdd
        dim.fillColor = UIColor.black.withAlphaComponent(0.55).cgColor
        view.layer.addSublayer(dim)
        frameLayer.fillColor = UIColor.clear.cgColor
        frameLayer.strokeColor = UIColor.white.withAlphaComponent(0.18).cgColor
        frameLayer.lineWidth = 1
        view.layer.addSublayer(frameLayer)
        cornerLayer.fillColor = UIColor.clear.cgColor
        cornerLayer.strokeColor = accent.cgColor
        cornerLayer.lineWidth = 4
        cornerLayer.lineCap = .round
        cornerLayer.shadowColor = accent.cgColor
        cornerLayer.shadowRadius = 10
        cornerLayer.shadowOpacity = 0.9
        cornerLayer.shadowOffset = .zero
        view.layer.addSublayer(cornerLayer)

        let title = UILabel()
        title.text = titleText
        title.textColor = .white
        title.font = .systemFont(ofSize: 17, weight: .semibold)
        title.textAlignment = .center
        let hint = UILabel()
        hint.text = hintText
        hint.textColor = UIColor.white.withAlphaComponent(0.62)
        hint.font = .systemFont(ofSize: 13)
        hint.textAlignment = .center
        hint.numberOfLines = 0
        let stack = UIStackView(arrangedSubviews: [title, hint])
        stack.axis = .vertical
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)

        let close = UIButton(type: .system)
        close.setImage(UIImage(systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)), for: .normal)
        close.tintColor = .white
        close.backgroundColor = UIColor.white.withAlphaComponent(0.1)
        close.layer.cornerRadius = 20
        close.layer.borderWidth = 1
        close.layer.borderColor = UIColor.white.withAlphaComponent(0.14).cgColor
        close.accessibilityLabel = "Close"
        close.translatesAutoresizingMaskIntoConstraints = false
        close.addTarget(self, action: #selector(cancel), for: .touchUpInside)
        view.addSubview(close)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -32),
            stack.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -48),
            close.widthAnchor.constraint(equalToConstant: 40),
            close.heightAnchor.constraint(equalToConstant: 40),
            close.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
            close.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8)
        ])
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
        let side = min(view.bounds.width, view.bounds.height) * 0.68
        let box = CGRect(x: (view.bounds.width - side) / 2, y: (view.bounds.height - side) / 2 - 30, width: side, height: side)
        let hole = UIBezierPath(roundedRect: box, cornerRadius: 22)
        let all = UIBezierPath(rect: view.bounds)
        all.append(hole)
        dim.path = all.cgPath
        frameLayer.path = hole.cgPath
        cornerLayer.path = Self.corners(box, radius: 22, length: 34).cgPath
        if let p = preview, let conn = p.connection, conn.isVideoOrientationSupported {
            conn.videoOrientation = Self.orientation(view.window?.windowScene?.interfaceOrientation ?? .portrait)
        }
        if let out = session.outputs.first as? AVCaptureMetadataOutput, let p = preview {
            out.rectOfInterest = p.metadataOutputRectConverted(fromLayerRect: box.insetBy(dx: -40, dy: -40))
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        sessionQueue.async { [session] in if !session.isRunning { session.startRunning() } }
        // The corners breathe while it looks.
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 1
        pulse.toValue = 0.55
        pulse.duration = 1.1
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        cornerLayer.add(pulse, forKey: "pulse")
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        sessionQueue.async { [session] in if session.isRunning { session.stopRunning() } }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !done, let code = objects.compactMap({ $0 as? AVMetadataMachineReadableCodeObject }).first?.stringValue, !code.isEmpty else { return }
        done = true
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        cornerLayer.removeAnimation(forKey: "pulse")
        // A quick flash of the corners, then away.
        let pop = CABasicAnimation(keyPath: "lineWidth")
        pop.fromValue = 4
        pop.toValue = 8
        pop.duration = 0.18
        pop.autoreverses = true
        cornerLayer.add(pop, forKey: "pop")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) {
            self.dismiss(animated: true) { self.finish(code) }
        }
    }

    @objc private func cancel() {
        guard !done else { return }
        done = true
        dismiss(animated: true) { self.finish(nil) }
    }

    private static func corners(_ r: CGRect, radius: CGFloat, length: CGFloat) -> UIBezierPath {
        let p = UIBezierPath()
        // top-left
        p.move(to: CGPoint(x: r.minX, y: r.minY + length))
        p.addLine(to: CGPoint(x: r.minX, y: r.minY + radius))
        p.addArc(withCenter: CGPoint(x: r.minX + radius, y: r.minY + radius), radius: radius, startAngle: .pi, endAngle: .pi * 1.5, clockwise: true)
        p.addLine(to: CGPoint(x: r.minX + length, y: r.minY))
        // top-right
        p.move(to: CGPoint(x: r.maxX - length, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX - radius, y: r.minY))
        p.addArc(withCenter: CGPoint(x: r.maxX - radius, y: r.minY + radius), radius: radius, startAngle: .pi * 1.5, endAngle: 0, clockwise: true)
        p.addLine(to: CGPoint(x: r.maxX, y: r.minY + length))
        // bottom-right
        p.move(to: CGPoint(x: r.maxX, y: r.maxY - length))
        p.addLine(to: CGPoint(x: r.maxX, y: r.maxY - radius))
        p.addArc(withCenter: CGPoint(x: r.maxX - radius, y: r.maxY - radius), radius: radius, startAngle: 0, endAngle: .pi * 0.5, clockwise: true)
        p.addLine(to: CGPoint(x: r.maxX - length, y: r.maxY))
        // bottom-left
        p.move(to: CGPoint(x: r.minX + length, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX + radius, y: r.maxY))
        p.addArc(withCenter: CGPoint(x: r.minX + radius, y: r.maxY - radius), radius: radius, startAngle: .pi * 0.5, endAngle: .pi, clockwise: true)
        p.addLine(to: CGPoint(x: r.minX, y: r.maxY - length))
        return p
    }

    private static func orientation(_ o: UIInterfaceOrientation) -> AVCaptureVideoOrientation {
        switch o {
        case .landscapeLeft: return .landscapeLeft
        case .landscapeRight: return .landscapeRight
        case .portraitUpsideDown: return .portraitUpsideDown
        default: return .portrait
        }
    }
}

extension UIColor {
    /// "#rrggbb" / "#rgb" (CSS colours the web side reads from the theme).
    convenience init?(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }
}
